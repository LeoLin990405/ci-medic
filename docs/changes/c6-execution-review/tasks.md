# C6 execution-review — tasks（v4b）

一次合并（A 级）。容器沙箱与真实 Worker 在 `c6b-container-sandbox`（阶段 0 只有存根）。合并顺序：C4 → C7a → **C6** → C7b → C8（登记表 R16）。证据写进 `reports/<role>-<task>-<YYYYMMDD-HHMM>.md`。

| ID | 角色 | 内容 | 验收标准 | 证据命令 |
|---|---|---|---|---|
| A0 | 审计者①② | 规格审计（绑定聚合哈希；H-09：两个独立的 Codex 会话，同厂商，独立性有限） | 两人都 MERGE | `changes/README.md` 的哈希命令 |
| A0b | Leo | 高风险批准 | DECISIONS.md 有记录 | — |
| T1 | 测试者 | 为全部 59 个 `#### Scenario:` 写验收测试（`tests/acceptance/c6/`，名含 `Scenario: <完整名>`；文件名前缀按规格文件：`task-run*`、`stop*`（C6-STOP）、`launcher*`（C6-TR-09c、10、12）、`integration*`、`workers*`、`review*`、`sandbox*`）；表驱动场景每行一个子用例；进程判定用生命周期日志 + 互斥探针 + 标记采样三类证据，不靠执行器自报；kill 计时按 R17 | 场景数 = 59（贴 `grep -c '^#### Scenario' specs/*.md` 的输出） | `npx vitest list tests/acceptance/c6 --json` |
| T2 | 测试者 | 在基线（C7a 合并后的 main）上运行 T1，干净的红 | 全部 failed，无收集错误，计数相符 | `npx vitest run tests/acceptance/c6 --reporter=json` |
| D0 | 开发者 | 读规格，提 QUESTION；涉及隔离、kill、契约的一律停等 | QUESTION 列表 | `ls reports/` |
| D1 | 开发者 | 端口与 fake（`WorkerRunner`、`Sandbox`、`Vcs`、`ProcessControl`）；两个工厂与工厂契约测试（C6-FAC-01、02）；TaskRun、ReviewRun 状态迁移与 INV-TR-1..9、INV-RR-1..5 单元测试（每条不变量一个测试，非法迁移被拒） | Canon TDD 证据（测试清单 + 每个新测试的红、绿） | `npx vitest run tests/unit/execution tests/unit/review` |
| D2 | 开发者 | **小样实测**（先做，结论写进开发报告）：`NODE_OPTIONS=--title=…` 在 macOS 与 Linux 上 `ps` 可见；`ps -axo pid,pgid,lstart,time,rss,command` 两平台格式；Node 测试运行器 TAP 中嵌套测试身份的表示；组长退出后组成员的 pgid 与信号语义；`sandbox-exec -p` 策略只放行 `tree/`、临时目录与探针锁时 Node 与 `npm test` 能否正常运行；L0 默认阈值在 fixture 上不误伤 | 每项贴原始输出；任一项结论与 design D-3/D-5 不符时写 QUESTION 并停等 | 开发报告 |
| D3 | 开发者 | 启动器：两段式启动（`ready` → 等放行 → fork Worker）、新进程组、L0 两类限制、墙钟、父管道断开 1 s 结束、`sandbox-exec`、生命周期记录器与 `readLifecycle`、互斥探针（C6-TR-09c、10、12） | Canon TDD 证据 | `npx vitest run tests/acceptance/c6/launcher*` |
| D4 | 开发者 | 导出工作区、快照判定（不写对象）、集成仓库与按快照建树（C6-INT、C6-TR-06） | 同上；C6-TR-06b 通过 | `npx vitest run tests/acceptance/c6/integration*` |
| D5 | 开发者 | `start_worker`：可信绑定、`beginSpawn`、启动器握手、放行前同步复查、`appendProgress`、唤醒复查、本地截止、清空、退出分类、`recover`（含 D-3 的归属判定）、`cleanup`（C6-TR-01..09、11） | 同上；为 `disp.before_begin_spawn`、`disp.after_begin_spawn`、`disp.after_os_spawn` 留测试钩子（`03` §10） | `npx vitest run tests/acceptance/c6/task-run*` |
| D6 | 开发者 | `stop_worker`、停止流程、宽限缩短、dead 后补写（C6-TR-08、C6-STOP-01） | 同上；STOP-01a 的 20 次测量写进报告 | `npx vitest run tests/acceptance/c6/stop*` |
| D7 | 开发者 | mock Worker 九种模式、输出翻译与 `tool_signature`（C6-MOCK-01、C6-OUT-01） | 同上 | `npx vitest run tests/acceptance/c6/workers*` |
| D8 | 开发者 | `run_review`：静态先行、树准入（`base`/`head` 任一角色）、测试文件取自 base、身份核对与锁文件期望结果比对、两段式启动与复查、截止、kill（直接 SIGKILL）、恢复规则（C6-REV） | 同上 | `npx vitest run tests/acceptance/c6/review*` |
| D9 | 开发者 | `requiredSandbox`、执行前绑定、`runCommandInSandbox(worktree)`（C6-SBX、REV-11） | 同上 | `npx vitest run tests/acceptance/c6/sandbox*` |
| D10 | 开发者 | 自检：可信 runner 跑 gate 全绿（含 `closed-surface`、`core-touch`；需要 Docker 的步骤由 PM 在 worktree 外执行）；全新子 Agent 对抗自审，Important 全部修完；开发报告 | 回执末行 `GATE PASS <sha> complete`；场景映射按完整场景名，表驱动场景的子用例名为 `Scenario: <完整场景名> [<行>]` | `node <runner>/gate/driver/index.mjs --repo . --sha <S>`（C1-GATE-01） |
| A1 | 审计者①② | 代码审计（绑定 SHA），逐条「需求→场景→测试→代码」打勾；随机抽 3 个新单测在实现前的提交上重跑须失败；变异检查 | 两人都 MERGE | 审计报告 |
| A2 | PM | 合并（`03` §8.3）+ 合并后在 main 上用可信 runner 重跑 gate | 回执 | `git merge --no-ff …`；`node <runner>/gate/driver/index.mjs --repo . --sha <main>` |
| A3 | 开发者 | 归档（`03` §8.4） | 四项齐全 | `ls docs/changes/archive/c6-execution-review` |

## 变异检查（A1 必做，至少 8 项，结果写进审计报告）

1. `recover` 在 `spawn_intent_at` 存在时仍调用 `execute` → C6-TR-03a 的 b 行必须失败。
2. 发信号前不核对进程组归属与标记 → C6-TR-03b、STOP-01b 必须失败。
3. 他机痕迹或扫描失败按「已停止」处理 → C6-TR-03b 的 c、d 行必须失败。
4. OS spawn 前不复查 → C6-TR-02a 的 e 行必须失败。
5. scope 只检查改名的新路径 → C6-TR-06a 的 b 行必须失败。
6. 先写 git 对象再判定 → C6-TR-06b 必须失败。
7. 审查不把测试文件换成 base 版本，或不与锁文件期望结果比对 → C6-REV-05a 的 a、e 行、REV-05b 的 b 行必须失败。
8. worktree 执行未登记的树 → C6-SBX-02a 的 c 行必须失败。
9. kill 时宽限不缩短 → C6-TR-04b、STOP-01c 必须失败。
10. 启动器不在父管道断开时结束 Worker → C6-TR-10a 的 g 行必须失败。
12. 放行前不复查（复查与放行之间插入 `await`）→ C6-TR-02a 的 e 行、REV-07c 必须失败。
13. 只按 pgid、不核对 `CIMEDIC_OUTBOX_ID` 标记判定归属 → C6-TR-03b 的 b 行必须失败。
14. `stop_worker` 先做信任校验 → C6-TR-08a 的 g 行必须失败。
15. 审查恢复不看放行授权文件 → C6-REV-08a 的 f 行必须失败。
16. 快照校验后不在 exec 前再核对 → C6-SBX-02a 的 g 行必须失败。
11. 执行器因「没有进展」停止 Worker → C6-TR-11c 必须失败。
17. 执行后不复核快照 → C6-SBX-02a 的 i 行必须失败。
18. 停止循环结束组 A 后不重读记录 → C6-TR-08a 的 k 行必须失败。
19. 向组 A 发信号前不核对 `launcher_start` 与命令行 → C6-TR-03b 的 j 行、TR-08a 的 l 行必须失败。
20. 补写的审查结论用 `stop_worker` 的 id 作 `outbox_id` → C6-TR-08a 的 h 行必须失败。
21. mock 直接在工作区上调用 `applyFixturePatches` → C6-MOCK-01a 的 [step2-integrated] 必须失败。
22. 在写 go 时就记 `start`（不等 exec 确认）→ C6-SBX-02a 的 k 行必须失败。
23. 在 fork 前或启动器里复核快照、复核后才落 pid 记录 → C6-SBX-02a 的 g 行第二次运行必须失败。
24. 组 A 核验失败就中止整轮停止 → C6-TR-08a 的 m 行必须失败。

## 完成定义

`03` §8.3 五条与 §8.4 四条全部满足；`AGENT.md` 写明 C6 没有新 npm 依赖、启动器是本仓库代码；SAFETY.md 写明：worktree 只执行 `TRUSTED.lock` 登记的树、为什么（同 UID）；无法发现的后代（非 Node 且 `setsid`）属于残余风险；多机部署时他机进程无法回收（`worker_unconfirmed`，名额保持占用，按 RUNBOOK 处理）；真实 Worker 与容器沙箱在 c6b，未交付时 M3、PRD-S14 为缺项。
