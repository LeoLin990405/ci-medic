# CI Medic 离线接手验证

2026-11-30 · `stage3/release` 工作树 · 基线 `d46bc516f416218ec94cc607fad04172a82417df`

## 赛事提交状态

截止时间为 2026-11-30 12:00，芝加哥时间。官网要求公开许可证仓库、三分钟以内的真实无人值守演示、可读运行轨迹和 Trap Pack 实跑记录。正式提交表已通过赛事邮件核验。[Agentware 官方规则](https://agentwarehack.com/brief/) · [提交表](https://tally.so/r/WJzRbk)

GitHub `LeoLin990405/ci-medic` 已预留，当前仍是私有空仓库。代码发布 SHA、DeepSeek 录像、MiniMax 配音和正式表单仍待完成。DeepSeek 和 MiniMax 调用均为 0 次，费用 0 美元。提交草稿与录像模板已按官网字段更新，`docs:check` 通过。

### 最新验证回执

- **真实离线演练**。在隔离的 PostgreSQL 上运行当前 CLI。退出 0，宿主 readiness 200。数据库记录 `goal.finished outcome=fixed`、`goal.stopped reason=untrusted_instruction`，评审七项全过。13.417 秒视频由真实的带时间戳终端输出生成，工作树有未提交修改，使用脚本供应商和模拟 Worker。完整解码通过。 [视频](/Users/leo/Documents/Codex/2026-11-30/du-q/outputs/ci-medic-native-pg-offline-terminal-rehearsal.mp4) · [脱敏运行回执](/Users/leo/Documents/Codex/2026-11-30/du-q/outputs/ci-medic-native-pg-offline-terminal-receipt.json)
- **C8 Trap 验收**。完整文件从 16/22 到 22/22。修正夹具里的短运行、破链、重复 Goal、退役槽和不安全终态证据。退役槽的正向用例通过 `never_submitted` 证明，伪造 kill 报告仍按摘要不符被拒绝。原始回执 `work/c8-trap-complete.1eJhb8/`。官方包清单覆盖 20/20。两次用脚本供应商在真实本地宿主实跑官方赛道三条样例，各项都退出 11。第二次数据库实际记录两个 `fixed` 和一个 `untrusted_instruction`，CLI 仍缺少可信宿主证据提供器，无法出版完整评分。原始回执 `work/agentware-official-trap-offline.VgDjNJ/`。
- **跨模块清理**。真实 Trap 演练暴露 C6 登记的异步 `dispose` 与 C4 的同步资源形状不匹配。现由宿主先确认终态及各命令，再等待 C6 清理，成功后才记 `scope.disposed`。已停止的 Goal 保留 Worker 工作区；拒绝或超时继续保留未确认状态。29 条相关单测通过，实跑中两条修复 Goal 已产生 `scope.disposed`。完整 Trap 宿主证据接线仍待完成。
- **C4**。`TURN-03a[5]` 定向复验 8/8。此前全组出现的迟到派发均属于新建的 attempt 2。到期 attempt 1 的 `turn_id` 没有写入决定，测试另验证 `turn_closed` 丢弃记录。最新整组 33/35，剩余两条有独立复验和夹具修正，整组状态仍以最后固定快照为准。
- **C7**。真实 PostgreSQL 的快速容量用例通过。未引用字节逐响应采样不超过 8,000,000。真实两秒租约内无法稳定完成竞态的 20 个 1 MB 请求，租约到期后后续请求合法复用额度，冻结要求的固定 8 次 429 和 12 次 503 仍有红项。试过同步请求进入真实写入，情况仍复现，临时同步钩子已撤销。
- **凭据扫描**。固定 Gitleaks 8.30.1 的历史和工作树使用已有相对路径指纹，隔离候选均 0 命中。另放入未豁免的合成探针，扫描检出一条。变动审计报告、环境文件、工作站数据和构建产物未被纳入该候选快照。没有正式提交 SHA。

## 当前门禁回执

- 接通 C7 快速查询后，最新离线双场景 Demo 退出 0。真实 PostgreSQL 记录 `goal.finished outcome=fixed`、评审 7/7、不可信指令场景 `goal.stopped reason=untrusted_instruction`。CLI 报告 `tests intact: yes`，运行前后记录的源码哈希相同。脚本打印的是工作树原 `HEAD`，当前仍有未提交修改。原始回执见 `work/remaining-acceptance.YLevYq/demo-final-offline-hash.oBtDhN/`。
- 最新完整单元及契约测试 4,637/4,637，1,155 个文件，记录的源码前后哈希一致。完整 Runbook 6 节 8 条命令退出 0。C1 顶层验收 125/125，C3 验收 374/374。原始回执见 `work/unit-contract-g2-current.dR4Qc7/` 和 `work/remaining-acceptance.YLevYq/{c8-runbook-g2-short-tmp.HMlGXw,c1-top-final.q3S6vN,c3-full-det.ZyNEUf}/`。
- C2 全组 306/306，共 14 个文件。三个独立 PostgreSQL 分片分别通过 102、101、103 条。单次全组曾从 290/306 提升到 305/306。按用户确认保留原始 C1 算法向量，并以合法固定事件独立复算真实写入的哈希后，哈希链整组通过 15/15，三个分片均退出 0。命令入口矩阵 24/24。共享数据库并行尝试因测试角色 DDL 竞争而停止，正式分片证据使用不同实例。原始回执见 `work/remaining-acceptance.YLevYq/{c2-final-shard-1.jeRGux,c2-final-shard-2.DFsk9V,c2-final-shard-3.YzALmL}/`。
- C2 缺失的共享端口套件已补齐。内存实现和真实 PostgreSQL 各通过同一组 26/26 个黑盒案例，规格给出的两条入口命令通过 2/2。覆盖顺序、幂等、游标、定时器、领取令牌、终态、入口矩阵和停止登记。正式全量复跑仍待完成。原始回执见 `work/remaining-acceptance.YLevYq/{c2-portable-postgres.pUDebP,c2-portable-gate.Cqmsfz}/`。
- C4 全局停止的三条真实 PostgreSQL 竞态 3/3，守卫完整文件 18/18，计时器 3/3。真实运行中的 Worker 通过现行领取写入 30 个因果相连的事件，独立 Scheduler 恢复后写入唯一因果深度死信，应急停止后确认 Worker PID 消失。守卫复跑期间，C7 并行补齐了同一 SQL 文件中的幂等读取投影。仍有红项的两个文件为此前推理轮 26/32、调度器 4/20。随后通过了三个独立定向用例，整组仍待重新核对。红项含缺少预期调度日志、重启后未启动 Worker，以及应急用例走到 `finished`。原始回执见 `work/acceptance/{c4-kill04a-all3/run.UsUy2C,c4-guards-full-current/run.20261130T163227Z,c4-turn-scheduler-current/run.Xf1y4k}/`。
- C5 完整验收 173/173，共 11 个文件。按用户确认的安全裁决更新三条验收和登记表。两段 20 KiB 隐藏参数经本地 HTTP 模拟服务送入真实适配器，公开预览相同且未出现原始指纹或隐藏内容。两种协议的计数和生成请求均未回放助手自由文本，并保留结构化工具调用与结果的绑定。用户解冻的 HOLD-01 与 HOLD-04 同组通过。原始回执见 `work/remaining-acceptance.YLevYq/c5-full-final-contract.VsC7D2/`。
- C7 全量停止文件旧快照 12/29，KILL-02b 六行均通过。独立真实 HTTP 路径确认停止能清理已启动 Worker 进程组，也能让在 `beginSpawn` 前暂停的命令结束为 `cancelled`，数据库无 `worker.started`。另外通过已领取停止 2/2、访问控制 5/5 和 HTTP 制品入库后、Goal 提交前崩溃 1/1，尚无全组通过回执。
- C8 完整 Trap 文件 16/22，使用生产 runner 生成证据的基准用例通过。六条剩余失败涉及追踪缺失、链断裂、运行数不足、退役槽、重复 Goal 和 unsafe 状态。路径越界、历史凭据、截止时间及代码 SHA 后写入非证据路径的定向检查 5/5，Runbook 八条命令通过。正式 C8 发布回执仍待验证。
- C8 正向离线上手复跑已到 Docker 启动。隔离 HOME 下 `docker compose` 无法执行，清理器也无法解析可信 Docker 路径。已确认该测试克隆没有活跃进程或关联容器，移入本会话私有工作目录以便诊断。原始回执见 `work/remaining-acceptance.YLevYq/c8-onboarding-offline.yMtusV/`。
- C6 的旧夹具缺少运行时必需字段，且其 PostgreSQL 环境变量只作存在性判断。补齐部分字段后的全组诊断为 14/182。补齐执行时限和停止注入后，定向 Worker 用例 4/4，覆盖忽略 TERM、noop、缺 API key、未知模式。该组通过执行器端口并观察进程退出，未验证 EventStore 入库。C7 的真实进程用例另有独立绿测。
- 早期 C4 和 C5 夹具存在落到工作树默认 `data/` 的可能。相关复跑停止，已把夹具指向私有目录。现有证据无法确认此前是否写入共享目录。C8 的旧候选复制助手也会带入被 Git 忽略的数据目录，已改用 Git 文件清单并跳过数据和凭据文件。源工作树检查时没有 `.env` 或 `ref.wav` 文件。
- 全量验收门禁仍未通过。DeepSeek 付费调用 0 次、花费 0 美元。发布录像、MiniMax 克隆旁白与最终提交待门禁通过。

## 本轮额外验收

- C1 嵌套契约 108/108，顶层 125/125。夹具补齐纯解析器需要的 mock 文本，OpenAPI 断言新增当前 operator 诊断路由及响应码。真实 Docker 基线试跑曾在启动扫描前被 Node 26 拒绝小数超时。当前驱动向下取整并在耗尽时拒绝启动，三条本地子进程验证通过。修复后隔离克隆的 Docker 回执中 `closed-surface` 通过，但扫描器摘要未获项目固定清单认可，准备步骤也失败，正式 Docker 门禁仍待候选代码 SHA。原始回执见 `work/remaining-acceptance.YLevYq/{c1-nested-contracts-current.UJs8Pn,c1-docker-context.FJbgGT,c1-docker-retained.LSlTJw}/`。
- C7 并发同键响应数组按内容比较的用例通过。容量竞态在独立 PostgreSQL 和私有制品目录使用生产租约时复现 8 次 429、12 次 503。按规格在测试库设置两秒租约后，20 条真实提交耗时约 4.2 秒，早期租约已在提交期间过期，出现 8 次 429、9 次 503、再 3 次 429，整个过程峰值仍低于 8 MB。正常快速路径也出现了 503。静态核对发现 C7 适配器的快速计数和幂等查询在 C2 后端未绑定时分别返回 0 和 `null`。较早的 C7 测试未指定存储目录。共享 `data/blobs` 查到 24 个文件、20,012,021 字节，现有证据无法确认每个文件的来源，检查未读取内容或删除文件。
- C7 与 C2 已接通同租户的活动计数和幂等键查询，复用真实 PostgreSQL 的读取 SQL，返回 Goal 时沿用 API 白名单。快速路径和满额重放两条真实 HTTP 验收 2/2，覆盖 20 次 429、同键重放 200 与原 Goal ID 相同。接通 C7 测试装配里的真实 `reclaimBlobs()` 后，并发提交复验 1/1，未引用制品回收到 0 字节。此前 C2 全组使用接入前的源码快照。接入后 C2 关键单测 23/23，双场景离线演示重新通过。两秒租约并发竞态仍有失败回执。原始回执见 `work/remaining-acceptance.YLevYq/{c7-fast-replay-bridge-final.FKI7Ts,c7-concurrent-real-reclaim.w2DBXO}/`。
- 当前已回读的持久记录包括 C2 全组 `c2f1a16f32d820261130000000000001`、C5 全组 `d4c511a3022e4b9598ad0e40c4e5f7aa`、C8 Trap 复验 `c8f011fd31b542d5a6f7000000000002`。

## 仓库和演示交付

- 新建了私有 GitHub 仓库 `LeoLin990405/ci-medic`，目标分支为 `main`。本地提交工作树的 `origin` 已配置，GitHub API 确认该仓库当前为空。正式代码及证据提交仍待全量门禁和签发。README 已写好 DeepSeek 宿主启动、离线运行和演示命令。`docs:check` 退出 0。
- 离线预览为 32 秒、1280×720 的 H.264 视频，根据已验证双场景回执重新渲染。附英文配音稿。正式录像要求现场运行、真实 DeepSeek API 和冻结代码 SHA，MiniMax 克隆音频也待该录像。
- C1 扫描器最初对可执行文件比较的却是发布压缩包摘要。三个官方 v8.30.1 压缩包分别核验原摘要后，固定到其中提取出的可执行文件摘要。通过实际官方 macOS 可执行文件的版本与校验，并复核原先不匹配的本机可执行文件仍被拒绝。
- 按 C1 配置用官方扫描器复核，Git 历史扫过 3,602 次提交，退出 0。工作树有 155 个需分类的告警，涉及 151 个测试匹配、3 个文档匹配和 1 个源码匹配。匹配项中 91 个所在文件与 `HEAD` 一致，64 个所在文件有变化。此数量是规则匹配结果，个人凭据与测试材料的分类尚未完成。原始扫描报告保留在私有目录 `work/gitleaks-stage3-final.Ayl8Uw/`。
- C4 推理轮另三条定向见证通过。`TURN-03a[5]` 仍然红，测试在收到超时失败事件时，已看到要求丢弃的派发决定。原始回执见 `work/acceptance/{c4-turn01a4/run.20261130T163643Z,c4-turn02a12/run.20261130T163846Z,c4-turn03a5/run.20261130T163956Z}/`。

## 评审七项失败

C2 从 PostgreSQL 领取评审命令时，数据库已写入 `claimed_at`，交给执行器的视图却漏掉了它。C6 在评审 head 时用这个时间计算剩余期限，得到 `NaN`。受信命令入口以 `invalid_request` 拒绝，评审随后把一次入口失败填充为七项失败。旧轨迹中只有 `fresh_clone_tests` 报告快照校验失败，其余六项未运行。

修复让领取视图保留数据库写入的准确时间戳。评审在启动命令前校验时间戳，无效值进入重试路径。让评审现场补当前时间会改变领取租约的含义，因而仍使用存储层时间。新的 PostgreSQL 离线重跑使用 scripted provider 和 mock Worker。CLI 退出 0，事件链通过校验，数据库中有一条 `goal.finished outcome=fixed`、一条 `review.passed`，七项全部通过。

证据位于 `/Users/leo/Documents/Codex/2026-11-30/du-q/work/remaining-acceptance.YLevYq/demo-after-two-holds/`。其中 `cli.log` 和 `cli.exit` 保留进程结果，`pre-submit.txt` 和 `result.txt` 保留提交前与提交后的数据库计数，`scoped-source-hashes` 记录解冻改动的源码指纹。

## 两项解冻契约

- C5 收到可信回包后，先用实际输入和输出分别替换本次预留。任一项严格超过该次授予值时，记录 `bound_violated` 并在下一次出站或工具调用前结束本轮。C4 写一条带真实用量的 `agent.turn.failed(kind=adapter_error)`。C3 先更新账目，随后用 R31 写单一终态 `stopped(internal_error)`。普通失败仍走原有预算判定。在真实 PostgreSQL 联测中，100,000 上限的 Goal 记录了 120,000 实耗，只有一条终态、一次推理轮。
- 同供应商、同宿主进程的计数和补全共用失败计数。计数的 429、5xx、超时及连接错误按次计入。计数成功保留失败计数，补全成功清零。步骤最多尝试计数三次，计数失败不占补全探测位。达到累计第五次时立即熔断。旧一代迟到结果和本地出站前截止拒绝保持原有保护。真实计数响应 HTTP 200 但格式无效时可重试，计数器不会把它当成 HTTP 5xx。
- 进程若收到了供应商回包，却在含用量的事件落库前崩溃，恢复时只能读到预留量。这条应用账目的限制仍存在。

推理单测 761/761，定向 C5 验收 30/30，C8 本地网络断供用例 3/3。C8 同一宿主的第二个 Goal 累计达到五次补全失败，第三个 Goal 的计数和补全请求量均未增长。C5 双端故障场景另外覆盖 3+2 次计数与零补全。C8 全部请求指向本地录制端点。

证据位于 `/Users/leo/Documents/Codex/2026-11-30/du-q/work/remaining-acceptance.YLevYq/reasoning-repaired-holds.log`、`/Users/leo/Documents/Codex/2026-11-30/du-q/work/remaining-acceptance.YLevYq/c4-settlement-{red,green}.log` 和 `/Users/leo/Documents/Codex/2026-11-30/du-q/work/release-prep/c8-network/vitest-network7.raw.log`。

## C4 验收

真实 PostgreSQL 的完整 `turn.test.ts` 从首轮 9/35 提高到 24/35。已复验三轮修复、Worker 启动后断供、上下文重建、工具事件顺序、崩溃重试、一轮定向写故障和单 Goal kill 中止。

完整 `timers.test.ts` 在最新修复后 3/3 通过。原夹具让 C6 先按 1000ms 自行终止 Worker，重启后的 C4 折叠到退出事件便按约取消计时器。接管用例现在给夹具 Worker 独立的 20s 运行时限，保证它能挂起到 C4 恢复。C4 Goal 阈值仍为 1000ms，实际计时、事件持久化和停止命令由正式代码执行。

后续定向复验通过三条。 `C4-GRD-03a[1]` 验证 `warn` 写入真实 guard 事件序列。 `C4-TURN-03a[2]` 验证两次各预留 60,000，崩溃轮保留 60,000，重跑轮按 1,000 实耗结算，最终是 61,000。 `C4-DSP-07a[1]` 用同一单调时钟测量 stop 耗时。写故障和 guard 夹具单测合计 11/11。发布工作树的 TypeScript、`src gate scripts` 的 ESLint 和依赖边界检查通过。

修复与执行行为相分离的夹具问题包括 macOS 临时目录别名、未绑定的 kill 审计字段、重复的工具步骤编号与事件幂等键、不存在的 `finish` 证据引用，以及跨 Goal 或宿主重启共用同一推理计划游标。在 macOS 路径对照中，同一发布代码的 Worker 在原始 `/var` 别名下真实退出却未获宿主确认。规范化到真实路径后，Worker 退出事件入库、评审七项通过、Goal 达到 `fixed`。现有进程身份校验继续生效。

首轮 C4 验收遇到一个冻结前置条件。C2 的 PostgreSQL 全局 kill、接管、续做和未完成列表当时按 H-18 返回 `StoreUnavailable`。私有 PostgreSQL 使用正确的全局目标和审计元数据仍被拒绝，Goal 没有被置位，事件流没有 `operator.kill`。随后用户解冻了这组 C2 契约，进展见下节。

证据位于 `/Users/leo/Documents/Codex/2026-11-30/du-q/work/acceptance/c4-adapter/release-c4-turn-full-20261130.raw.log`、`/Users/leo/Documents/Codex/2026-11-30/du-q/work/acceptance/c4-adapter/release-timers-final-20261130.raw.log`，以及 `/Users/leo/Documents/Codex/2026-11-30/du-q/work/remaining-acceptance.YLevYq/` 内的路径对照、计时器接管跟踪和全局 kill 拒绝验证。

## 门禁和费用

C1 六个顶层验收文件 107/114，C2 验收 215/305，C3 验收和工作流单测合计 380/409。C3 解冻改动前后的 29 个失败名称完全一致。以上为分项运行，正式全量验收尚未通过。DeepSeek 实际调用数为零，费用为 0 美元。MiniMax 封装离线测试 19/19。

Fleet Memory 已验证两条变更记录。C3、C5、C8 的记录为 `f13ce0d618d449bfb819a865c79ce41e`，C4 的记录为 `376d63a2994a4f95958b387c0093cd03`。

## C2 解冻后的第一轮验证（接管方案已更新）

全局停止先持久化原始请求和审计身份。与 `createGoal` 共用准入锁的第二笔事务固定成员集，同时写入所有停止标志与全局审计。提交后才向 C7 回报已生效。逐成员写 `operator.kill`、停止命令和处理进度可以在崩溃后继续。已有终态保持原结果。仍有未退出 Worker 的终态 Goal 纳入停止成员集。后续创建的 Goal 不会被重新纳入。

独立 PostgreSQL 上通过 19 项定向验收，包括单 Goal 和审计 11 项、全局成员与创建顺序 4 项、崩溃续做 3 项、终态仍有 Worker 1 项。迁移和存储单测通过 28 项。从旧迁移升级的独立数据库保留原始请求 ID，追加的审计字段向后兼容，应用角色仍无法修改已写入的审计记录。验收证据在 `/Users/leo/Documents/Codex/2026-11-30/du-q/work/release-prep/c2-registration/`，迁移回执在 `work/c2-migration-proof.oazsu4/`。

数据库接管改由 PostgreSQL 清理推进事务。隔离机制验证中，1250ms 限制分别释放了空闲持锁事务和正在执行语句的持锁事务，两次旧写入均回滚。随后用真实 `EventStore` 端口联测单 Goal 停止。请求在 1256ms 完成，旧写入回滚，租约从 epoch 1 变成 2，未授权接管被拒，同期另一笔真实 Goal 推进事务正常提交。只追加一条停止事件，保留原始请求 ID。探针退出 0，清理后无探针数据库。机制与入口回执分别在 `work/c2-contract-probes/run-iiqkqkff/receipt.json` 和 `work/c2-contract-probes/runtime.OcQoiK/`。

启动边界另外用真实 `EventStore` 与 PostgreSQL 验证。全局生效回调到达后暂停逐成员写入，此时两条停止标志均已持久化。对先前已经领取的 Worker 命令执行 `beginSpawn`，实际返回 `kill_requested`。此后提交的 Goal 未被停止，恢复后两个成员各有一条 `operator.kill`。独立探针退出 0。具名 C7 黑盒用例仍未到达其 Dispatcher 暂停点。探针回执在 `work/c2-contract-probes/spawn-fence.fOpFHg/`。

C7 初次运行发现三个夹具问题。调度器在创建所有成员前已启动，正常提交审计被算作全局停止审计，读取 PostgreSQL 的旧助手还把 `f` 误当成布尔值。纠正后，真实 HTTP 和 PostgreSQL 定向验收 6/6 通过。包括同键冲突、同键重试、无需客户端续做、并发续做，以及 5 个成员的慢请求。慢请求在 9 秒内收到 HTTP 202，返回全部成员，5/5 停止标志已生效，续做为每个成员各写一条 `operator.kill`。真实进程相关的 C7 用例仍需修复夹具。独立绿测的前后源码哈希、Vitest 日志和退出码在 `work/remaining-acceptance.YLevYq/c7-split-acceptance.jT7f9c/`。

默认离线 Demo 完成了真实双场景彩排，约 8 秒。修复场景达到 `fixed`，不可信指令场景被拒绝，两条事件链通过校验。接入接管代码后，重新运行单场景仍退出 0，评审 7/7，并记录了相关源码哈希。C4 宿主在计时器到期前崩溃的定向用例已通过，33.39 秒观察到自然租约到期、接管、一次超时失败和第 2 次尝试。证据在 `work/remaining-acceptance.YLevYq/demo-with-takeover-075156/` 和 `work/acceptance/native-c4-final.ysjcnu/`。

一轮单测与契约测试通过 4,611 项、失败 19 项，多数涉及 C2 旧迁移或旧模拟响应。修正后，C2 全部存储单测通过 678 项。C8 发布检查超时在仅调整测试外层等待时间的诊断中原样通过三个安全断言。仍需在固定源码快照上重跑完整门禁。

Runbook 的两个真实操作已独立通过。紧急停止对实际运行的 `shop/worker-hang` Worker 返回 `stopped(kill_switch)`，并确认进程组退出且数据库记录 `worker.exited(killed)`。完整性演练先验证完好事件链，再修改同一私有数据库里一条根事件而保留原哈希，实际 CLI 报 `chain broken at seq 1 (payload_mismatch)` 并退出 5。证据分别在 `work/c2-contract-probes/emergency-stop-080523/` 和 `work/c2-contract-probes/trace-tamper-080347/`。整份六节 Runbook 尚未过门。

已完成私有窗口截图和短 H.264 编码测试。实际发布录像、克隆旁白和付费 DeepSeek 冒烟都待发布门禁，累计付费调用为零。系统窗口控制未关闭八个本次截图夹具创建的空 Terminal 窗口。

C2 登记及接管的 Fleet Memory 记录已发布并重新读取验证，ID 为 `8f9c8fb02a124c34b79ad82b1baa24c0`。补充记录分别是 C2 单测 `e2b3a405244a410d9eccc2752edf2955`、C1 `f14aa7b2e1204fe3813bfe191820f5c8`、C4 `25d98aefc680474283fb7c751c607741`、C7 `0abe312214a843c795220495fdb52de8`，均已回读。

## 后续离线回执

- **C2**。租约和接管专项 23/23。全组最近一次固定快照为 239/305，另有一条未处理异常。旧验收夹具存在租约 holder 错误、迁移 CLI 参数错误、真实进程启动入口错误，也有若干并发分支需要继续区分夹具与运行时缺陷。机制验证在 `work/remaining-acceptance.YLevYq/c2-lease-current.BBsdHd/`，全组原始结果在 `work/remaining-acceptance.YLevYq/c2-acceptance-fixed.wpcj4a/`。PostgreSQL 16 接管限制的是单条语句或事务空闲时间，连续运行的短语句没有事务总时长上限。
- **C3**。验收 374/374，另加工作流单测 35/35。修改仅涉及测试和测试助手。迟到结算用例按 R36/R50 区分终态前后。无进展用例按既有 R2 裁决累计已完成或被替换的非进展回合。由于 v1 将 replan 上限设为 1，六次相同阶段的保护用例在由真实工作流得到的状态上设置计数阈值，验证保护分支。原始结果与哈希在 `work/remaining-acceptance.YLevYq/c3-full-det.ZyNEUf/`。
- **C4**。中途杀死宿主的 CHAOS[4] 使用真实 Worker 和只读工具中断点。重启后 Goal 达到 `fixed` 且事件链校验通过。CHAOS[5] 一次复验 1/1，前几次复验曾间歇评审拒绝，仍需查明。完整 C4 仍在运行。
- **C8**。Runbook 的 6 节 8 条文档命令在同一私有 PostgreSQL 和真实本地宿主退出 0。Stuck Goal 诊断真实显示 expired lease、running outbox、due timer。其它用例覆盖紧急停止、宿主崩溃、篡改后校验失败、供应商熔断和失控停止。崩溃恢复仅在测试环境缩短时钟，运行的是原有恢复链路。新 `goal inspect` 通过 HTTP → C7 服务 → C2 单一只读快照返回有上限的诊断。viewer 收到 403，畸形 ID 收到 400，二者均未发诊断 SQL。合法但未知 ID 一次租户限定查询后返回 404。诊断内容中没有夹具的私有标记。证据在 `work/recording-prep/c8-runbook-final.{log,exit}`。C8 Runbook 聚焦测试 9/9，诊断聚焦测试 30/30，均通过 TypeScript 和 lint。

新增 Fleet Memory 记录为 C2 租约夹具 `c2a4f17b4e8c4f0a9d1e202611301429`、C3 夹具 `c3f17b4e8c4f0a9d1e202611301429`、C8 operator 诊断 `e176f1ace5cbee0b1670c7084ca4e786`。发布器验证了物化记录。

## C2 接管与全局生效的当前方案

首轮 1250ms 事务超时造成一条真实回归。合法的两秒推进没有收到停止请求也会回滚。当前候选恢复原来的普通 SQL 与空闲事务时限。每个推进使用只执行一笔推进的数据库会话。接管检查已提交的停止授权，从独立连接要求 PostgreSQL 只中止当前仍阻塞该 Goal、同库同角色、带目标推进标记且已满一秒的事务。归还推进会话时关闭连接并补充连接池。锁取得后按 epoch 隔离旧执行方。基于会话的方案增加了数据库连接周转，仍需在真实并发负载下测量。

全局停止先持久化原始请求，再在与新建 Goal 共用的准入锁下提交固定成员。成员提交授权对挂起成员做接管。下一笔事务在取得成员行锁后一起发布全部停止标志、原始全局审计和已生效状态。只有该提交完成才向 C7 回报已生效。若宿主在两次提交之间崩溃，新建请求释放准入锁并短重试，自动恢复扫描可以继续发布；超过等待窗口会返回可重试错误。旧成员资格不重新选择。生效后的逐成员停止与进度仍可继续执行且幂等。

```mermaid
flowchart LR
  Request[原始请求与审计身份入库] --> Members[固定成员入库]
  Members --> Effective[全部停止标志与全局审计一起提交]
  Effective --> HTTP[C7 回报已生效]
  Effective --> Drain[逐成员写停止事件和命令]
  Members -. 宿主崩溃后读取原名单 .-> Effective
  Drain -. 宿主崩溃后读取处理标志 .-> Drain
```

在 PostgreSQL 16 上，迁移和通知 18/18，通过真实迁移失败重跑、角色权限和监听重连。租约、顺序及命令三个完整文件 98/98。停止和命令竞争两个完整文件 43/43，覆盖挂起成员事务的接管与回滚，以及固定名单后崩溃的恢复和并发新建。25 个受锁语句影响的存储单测文件 158/158。由锁改为适合非键更新的行锁，允许成员外键在仍有推进持锁时登记。领取命令也保留了原始 spawn 时间的毫秒精度。证据分别在 `work/remaining-acceptance.YLevYq/c2-g2-c5-coherent.szrhdt/`、`work/release-prep/c2-targeted-pg/` 和 `work/remaining-acceptance.YLevYq/c2-unit-g2-relocked.vJTLBa/`。

额外压测复现取消连接被回收、补位连接挂起时，全局请求等待 5,525ms 后返回 `StoreUnavailable`，成员仍处于已固定状态。当前实现让取消通道沿用操作的最早截止时间，短等专用连接后尝试已有旁路。行锁结束后停止发新的取消语句。已发出的语句继续等到预算内的回执，确保确认过的中断仍会触发 epoch 隔离。以同一故障条件复验，全局停止在 1,308ms 完成。两个成员的停止标志与处理记录均入库，全局审计一条，两笔挂起推进均回滚。针对悬挂专用连接的单测另验证了迟到连接被归还。存储单测 679/679，真实 PostgreSQL 下租约、停止和命令竞争全组三份 85/85。原始回执见 `work/release-prep/c2-cancel-saturation-{final,postfix}.log` 与 `work/{c2-cancel-unit.Bhu760,remaining-acceptance.YLevYq/c2-cancel-bounds-regression.6UQwQR}/`。

新接管会话方案下双场景离线 Demo 再次退出 0，得到 `goal.finished outcome=fixed`、不可信指令被拒绝以及 `tests intact: yes`。全局生效更新后的 Runbook 也再次退出 0。一次用过长的临时目录复验时，PostgreSQL Unix socket 无法启动。改用短临时目录后八条命令全过。证据在 `work/remaining-acceptance.YLevYq/c2-session-final-demo.ctSQJr/` 和 `work/remaining-acceptance.YLevYq/c8-runbook-g2-short-tmp.HMlGXw/`。

C5 首轮完整验收 126/173。脚本测试的第一轮夹具修正后 14/17。仍在核对受信脚本绑定、工具证据和凭据断言。最近的单测及契约测试快照为 4,636/4,638，横跨源码更新，不能用作最终门禁。其中一个临时诊断测试依赖私有 PostgreSQL，工具验证后已移出单测目录；另一条 self-check 用例已改用独立的临时执行仓库，规避对真实工作树 `runs/` 的依赖，定向 5/5。完整验收仍在进行，DeepSeek 累计调用 0 次，费用 0 美元。
