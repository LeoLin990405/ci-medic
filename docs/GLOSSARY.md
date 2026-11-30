# GLOSSARY（统一语言）

版本 v6-draft，2026-11-27（v6：H-12 合并，新增 External acceptance record、Evidence commit、Code SHA、Run slot、Latched ladder、Kill takeover、Blob lease、Host confinement；v5：随 C1 v5 增加 Execution snapshot、Self-check receipt、Run baseline 三个词；v4：并入 amendments-register R22～R36；吸收 C2～C8 阶段 0 提出的新词，以及 amendments-register R1～R15 和设计稿 §11.1 防失控守卫、`03` §5.6 工厂模式的新词）。规则见 `03-开发范式.md` §4：代码里的类型名、规格里的用词、事件名、日志字段都必须用这里的词；要引入新词，先改这份表；同一个概念只有一个名字。开赛后译成英文放进 `docs/GLOSSARY.md`，gate 的 `glossary` 步骤以它为准（C1-GLOS）。

表头：**术语**（代码和规格里的写法）｜**上下文**｜**定义**｜**不要叫它**。

## 1. 核心概念

| 术语 | 上下文 | 定义 | 不要叫它 |
|---|---|---|---|
| **Goal** | Orchestration | 一个外部目标：「让这个失败的 CI 恢复通过」。聚合根；事件流就是它的 `goal_seq` 序列 | job、ticket、run、request |
| **Task** | Orchestration | 为完成 Goal 派出的一次工作（`role`: worker 或 reviewer）。Goal 聚合内部的实体，只能经 Goal 修改 | job、step（step 是计划里的概念） |
| **Step** | Orchestration | large 工作流计划（Plan）里的一项，`id` 为 `s1..s4`。一个 Step 可以对应多个 Task（重试） | phase、stage |
| **Plan** | Orchestration | Super-agent 提交、Policy 批准的 Step 列表，带 `plan_version` | — |
| **Phase** | Orchestration | 工作流状态机的状态（`classify plan dispatch working reviewing recover final_review finalize finished stopped`）；即 Goal 的 `state` | stage、status（status 不用） |
| **Decision** | Orchestration / Reasoning | Super-agent 提出的、**尚未经过 Policy** 的意图；七种之一（`classify submit_plan dispatch retry replan finish stop`） | action、command、plan（plan 是 Decision 的一种结果） |
| **Policy** | Orchestration | 决定 Decision 能否生效的纯函数；结论写成 `policy.allowed` / `policy.rejected` | guard、validator（validator 指 schema 校验） |
| **Turn** | Reasoning | Super-agent 的一轮推理：若干只读工具调用 + 恰好一个决定工具调用；`turn_id` 标识 | round、iteration、call |
| **Super-agent** | Reasoning | 做 Decision 的 LLM 角色（经 pi 运行），只能提议，不能执行 | planner、router、orchestrator |
| **Worker** | Execution | 在沙箱里实际改代码的原生编码 Agent（`claude-code`、`codex`、`mock`） | agent（单用 agent 有歧义）、coder |
| **TaskRun** | Execution | Worker 的一次进程执行。聚合；一个 TaskRun 最多启动一次进程 | run（单用）、attempt |
| **ReviewRun** | Review | 一次审查执行（确定性检查 + 可选 LLM 审查）。聚合 | check run |
| **Check** | Review | ReviewRun 中的一项确定性检查（`check_id`） | rule（rule 属于 Policy） |
| **Sandbox** | Execution | Worker 与审查测试进程的隔离环境：`container` 或 `worktree`。`worktree` 是枚举名，v1 实现为**不含 `.git` 的导出目录**（防止仓库内容植入的 git hook 在宿主执行，C6 design D-2），只允许仓库自带的 fixture 使用 | jail、env |
| **Workspace** | Execution | 一个 TaskRun 专用的工作目录：从 Task 的 `base` 提交导出的、不含 `.git` 的目录（worktree 级）或容器挂载的同样目录（container 级）；diff 由宿主在外部计算 | workdir、checkout |
| **Integration workspace** | Execution | 宿主持有的、一个 Goal 已通过审查的改动累积所在的 git 仓库（只由宿主读写，Worker 看不到其 `.git`）；large 的后续 Step 从它的 Integration head 导出 Workspace | main branch、base |
| **Integration head** | Execution | Integration workspace 当前提交；`final` 审查的 `head` | tip |
| **Scope** | Orchestration | 一组 ScopeGlob；Task 允许改动的路径范围 | allowlist、paths |
| **ScopeGlob** | shared-kernel | 受限 glob（`*`、`**`、`?`、字面量）；构造时拒绝 `..`、绝对路径、保护路径 | pattern |
| **Allowed scope** | Orchestration | Goal 被授权改动的范围（来自 `goal.received.target.allowed_scope`）；每个 Task 的 Scope 必须是它的子集 | goal scope、root |
| **Protected path** | shared-kernel | 任何 Scope 都不能覆盖的路径（`.git/`、CI 配置、lockfile、依赖清单、`.env*` 等） | denylist |
| **Budget** | Orchestration | Goal 的上限：`max_tokens max_agent_turns max_worker_runs max_wall_clock_s` | quota、limit（limit 指 Limits） |
| **Spent** | Orchestration | Goal 已用量，与 Budget 同维度 | usage（usage 指单次 LLM 回复的 token 数） |
| **Limits** | Orchestration | 与单个 Goal 无关的系统常量（重试次数、超时等），每个 Goal 创建时固定一份快照（`limits_snapshot`） | config（config 是配置整体） |
| **StopReason** | shared-kernel | Goal 停止原因，封闭枚举（15 个） | error code、failure reason |
| **Outcome** | shared-kernel | Goal 成功结束的结果：`fixed`、`diagnosed_only` | result |
| **EvidencePointer** | shared-kernel | 指向 artifact 或事件的引用（`artifact:<sha256>[#Lx-Ly]` / `event:<id>[#…]`） | link、ref |
| **Artifact** | shared-kernel | 内容寻址的大块内容（日志、diff），按 sha256 存放 | blob（blob 指磁盘文件） |
| **Blob lease** | shared-kernel | 未被引用的 blob 的保留期（`blob_leases.leased_until`）；回收只删「无引用且租约过期」的 blob，`createGoal` 提交引用前在同一把 per-sha 锁下复核文件存在（R43） | — |
| **Event** | shared-kernel | Goal 事件流中的一条记录，过去时命名，只追加 | message、log |
| **Envelope** | shared-kernel | Event 的公共字段（`goal_seq`、`hash` 等） | header |
| **Command** | shared-kernel | outbox 里的副作用请求：`start_worker stop_worker run_review` | job、task（task 已被占用） |
| **Outbox** | Orchestration | 存放 Command 的表；与 Event 同事务写入 | queue |
| **Claim** | Orchestration | dispatcher 领取一条 Command；每次领取有新的 `claim_token`，只有当前 token 能追加进度、完成或失败该命令 | lock、checkout |
| **Spawn intent** | Orchestration | 执行器在 spawn 之前经 `beginSpawn` 持久化的启动意图（命令行上的 `spawn_intent_at`、`spawn_host`）：在 Goal 行锁下核对命令仍有效（未 kill、未终态、claim_token 当前、无该 Task 的停止命令）后写入；一旦写入，该命令永不再 spawn（R1） | spawn guard（v2 旧称，作废） |
| **Stop lane** | Orchestration | 停止命令的保留执行通道：领取优先、不占 Worker 隔舱 | — |
| **Re-arm** | Orchestration | 停止命令已 `done`/`dead` 时，同键再入队使它回到 `pending`、尝试数清零、payload 不变（R23） | — |
| **Two-stage launch** | Execution | 启动器先加互斥探针锁、写 pid 文件，等执行器经管道发来放行信号后才 exec Worker（C4-A8） | — |
| **Release signal** | Execution | 两段式启动中，执行器在复查命令仍有效之后发给启动器的放行信号 | — |
| **Retired** | Orchestration | 任务的结果或失败已被采纳；之后对它的任何结果都判 stale（C3） | — |
| **Terminating** | Orchestration | 任务已发出停止、正在等待退出（原因为 timeout、crash 或 runaway 之一）；副作用清单里显示为 `terminating` | stopping |
| **Token reservation** | Orchestration | 一轮推理开始时按 `turn_token_reserve` 预先计入 `spent.tokens` 的额度，轮末用实际 usage 结算（R24） | — |
| **Dead letter** | Orchestration | L3 守卫登记的、投递次数超限而无法消费的事件；该 Goal 进入 `stopped(internal_error)` | poison message |
| **Latched ladder** | Orchestration | 守卫 L2 阶梯一旦到达 `abort` 就锁定，只能继续升到 `stop`，即使 Worker 已退出（C3 V-7）；L0 只有 `terminate` 一级（R41） | — |
| **Kill takeover** | Orchestration | kill 路径对卡住的推进者的接管：epoch + 1，终止持有该 Goal 行锁、事务已开超过 1 s 的后端，再重试加锁；只有 kill 路径可用（R38） | force unlock |
| **Kill slot** | Orchestration | Scheduler 为 kill 已生效的 Goal 保留的推进槽，保证 kill 不被并发上限挡住 | — |
| **Drain rule** | Control | SSE 流与 kill 报告的排空规则：先输出已提交的全部事件，再输出结论（C7） | — |
| **Progress event** | Orchestration | 命令执行期间带 claim fencing 追加的事件（如 `worker.output`、`review.started`） | — |
| **Fingerprint** | Orchestration | 存储用于幂等比较的稳定摘要（`type v actor task_id causation_id payload_sha256`），不属于信封、不参与哈希 | checksum |
| **Correlation** | Orchestration | 结果事件与 Goal 当前引用（task、turn、plan_version、timer generation）的对应关系，分 current / stale / duplicate / unknown | — |
| **Executor** | Execution / Review | 执行某种 Command 的组件 | handler、worker（worker 已被占用） |
| **Lease** | Orchestration | 宿主对一个 Goal 的推进权，带 `epoch`（fencing 令牌） | lock、ownership |
| **Fencing** | Orchestration | 写入前核对 Lease（或 claim_token）仍有效，失效则拒绝写入 | — |
| **Cursor** | Orchestration | 某个消费者在一个 Goal 事件流上已处理到的 `goal_seq` | offset、checkpoint |
| **Timer** | Orchestration | 持久化的到期提醒，到期转成 `timer.fired` | timeout（timeout 指时长） |
| **Host** | — | 运行 Scheduler 和 Dispatcher 的进程；无状态，可多副本 | server、node |
| **Scheduler** | Orchestration | Host 中推进 Goal 的循环 | engine、loop（单用） |
| **Dispatcher** | Orchestration | Host 中领取并执行 Command 的循环 | runner（runner 指 Gate runner） |
| **Factory** | 全部 | 按 `kind` 与配置创建端口实现的组件：`create(kind, config)`，显式注册表，未知 kind / 非法配置 / 生产环境请求 fake 一律启动失败（`03` §5.6，C1-ARCH-02） | service locator、registry（注册表是工厂的一部分） |
| **Lifetime scope** | 全部 | 资源的生命周期范围（进程级或 Goal 级）；工厂返回的 `dispose` 挂在上面，结束时统一回收；代码里写作 `LifetimeScope` | scope（Scope 专指 Task 的路径范围） |
| **Guard** | Orchestration | 防失控守卫（设计稿 §11.1）：L0 硬限制、L1 预算闸口、L2 进展检测、L3 系统环；不依赖 Agent 配合 | watchdog |
| **Guard escalation** | Orchestration | 守卫的升级阶梯 `warn → narrow_tools → abort → terminate → revoke_lease → stop`；每一步写 `guard.escalated` | — |
| **Progress** | Orchestration | 「有进展」：阶段推进、工作区树哈希变化（`worker.progress`）或测试变绿；仅有输出或心跳不算 | liveness（liveness 指「活着」） |
| **Tool signature** | Execution / Orchestration | 一次工具调用的稳定摘要 `sha256(tool ‖ "\n" ‖ JCS(input))`；Worker 侧写在 `worker.output.tool_signature`，Super-agent 侧由 `agent.tool.called` 计算；L2 `repeat_tool_signature` 的依据（R25） | — |
| **Gate runner** | 流程 | `main` 的独立检出中的 gate 驱动；只有它能启动 gate 并签发可被合并信任的回执（C1-GATE-03、05） | CI |
| **Self-check receipt** | 流程 | 引导期开发者直接跑候选驱动得到的回执：第二行 `bootstrap: unaudited`，完成行为 `GATE PASS <S> self-check` 或 `GATE FAIL <S> self-check`；`verify-receipt` 一律不认，不能作合并凭据；只能用独立的 OS 账号和 `<repo>.gate-selfcheck/` 目录运行，对 Gate runner 没有读写权限（C1-GATE-05 v6） | PASS 回执 |
| **Run baseline** | 流程 | `red-green` 红跑所用代码的提交 R：通常就是 base；C1 引导时 base 上没有 `package.json`，R 取 B0（C1-GATE-06）。新增用例集合 N 仍相对 base 计算 | base（base 专指测试集合的比较基准） |
| **Gate surface** | 流程 | 决定 gate 怎么判的候选文件（`gate/**`、测试与 lint 配置、`package.json` 的 `scripts`、`tests/helpers/**`）；与基线不同时须两名审计者放行（C1-GATE-05） | — |
| **External acceptance record** | 流程 | 可信 runner 的 `external` 子命令在宿主上按 `gate/external.json` 执行一个 `MODE: external` 场景后签发的记录（runner 副本 + `.done`，再写 `reports/external/<S>/`）；`scenario-map` 只认同一 SHA 的这类记录（R49） | 外部报告（不可信的自报结果） |
| **Evidence commit** | 流程 | 只新增 `reports/gate/` 或 `reports/external/` 下文件的提交 E，用来携带回执副本（C1-GATE-03） | — |
| **Code SHA** | 流程 | 被 gate 验证、被合并的代码提交（S / D / F）；区别于携带证据的 Evidence commit | — |
| **Run slot** | 流程 | Trap Pack 中「某题第 n 次运行」的唯一身份，标签为 `trap-` + 摘要（C8） | run（单用） |
| **Trusted fixture** | Intake | 位于仓库自身 `fixtures/` 下、清单哈希与 `fixtures/TRUSTED.lock` 一致的 fixture；只有它的目标 `origin = fixture`（C1-CON-15） | sample repo |
| **Execution snapshot** | Execution | 执行可信 fixture 的命令前，由 `snapshotWorkCopy` 把工作副本复制进 0700 的新目录（不复制 `.git/`，不允许符号链接）、按其**实际内容**算出树哈希并对上 `TRUSTED.lock`、之后整份只读的那份目录；命令只在快照里运行，exec 之前再复核一次（C1-CON-15 v6） | worktree（worktree 是沙箱等级） |
| **Host confinement** | Control | local-ci 在宿主上执行可信 fixture 命令时的写入限制层（`sandbox-exec` / `bwrap`）；不可用时只有 `CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED=true` 才放行（R-C7r4-06） | sandbox（sandbox 指 Worker 沙箱等级） |
| **Untrusted repository** | Intake | 任何不是 Trusted fixture 的目标仓库（`origin = external`）；只能在 container 沙箱里运行（c6b） | — |
| **Trap item** | 测试 | Trap Pack 中的一项，按 `entry`（进入方式）分类，清单见 `trap-manifest.v1` | — |
| **Kill requested** | Orchestration | Goal 上的 `kill_requested`：单目标 kill 置位；全局 kill 在登记成员集的同一事务里对全部成员置位。它就是「kill 已生效」（R28） | kill effective（不另设名字） |
| **Kill id** | Control | kill 请求的幂等标识 `kill-<32 hex>`，由 kill 端点的 `Idempotency-Key` 派生；同键重试即续做（R7） | request id（request id 每次请求都新） |
| **Effect** | Orchestration | 状态机 `step` 的输出项：`need_decision emit enqueue schedule_timer cancel_timer` | action、side effect（side effect 指真实副作用） |
| **Trace** | Audit | 由一个 Goal 的全部 Event 渲染出的轨迹（`trace.md`、`trace.jsonl`）及链校验结果 | log、history |
| **Hash chain** | Audit | 每个 Goal 的事件哈希链：`hash = sha256(prev_hash ‖ JCS(header))`（公式 C1-CON-13） | — |
| **Chain head** | Audit | 链头，三种含义要区分写：**事件末行**（读到的最后一个事件的 `hash` 与 `goal_seq`）、**数据库链头**（`goals.last_hash`、`last_seq`）、**外部锚点**（操作员在系统外保存的值，供 `--expect-head` 检测尾部截断） | tip |
| **Kill** | Control | 操作员发起的紧急停止，单个 Goal 或全局；只经存储的 `requestKill` 一个入口生效（R4） | abort（abort 指中止一轮推理）、cancel |
| **Abort** | Reasoning | 中止正在进行的一轮推理（AbortSignal） | kill |
| **Redaction** | shared-kernel | 把密钥替换成 `[REDACTED:<kind>]` | masking、sanitize |
| **Untrusted block** | Reasoning | 拼进模型上下文的不可信内容，包成 `<untrusted source=… id=…>…</untrusted>` | quote、data block |
| **Flag** | infra | 功能开关，集中在 `config.flags` | toggle、feature switch |
| **Operator** | Control | 调用控制平面的人或脚本，持有 `viewer`/`operator`/`admin` 之一的 token | user、admin（admin 是角色名） |
| **Trigger** | Intake | 把外部失败信号翻译成 `SubmitGoal` 的入站适配器（`local-ci`、`github`） | webhook、source（source 是字段名） |
| **Fixture** | — | 仓库自带、经过审查的演示和测试用小项目及其场景；worktree 沙箱只允许它 | sample repo、demo |
| **Fixture manifest** | Intake | `fixtures/<name>/cimedic.json`（C1-CON-15）：可执行验收命令的唯一来源，绑定 fixture、base commit、allowed scope、命令 | — |
| **Script** | Reasoning | scripted provider 读取的剧本文件（C1-CON-16），按阶段给出模型回复，用于确定性测试 | fixture（不要混用） |
| **Idempotency-Key** | Control | `POST /v1/goals` 与两个 kill 端点的幂等键；API 提交的 Goal 以它为 `external_ref`；kill 由它派生 Kill id | request id |
| **Run label** | Intake | local-ci 派生幂等键时的标签；换标签即强制新建 Goal | — |
| **Scenario** | 规格 | 规格里的一个 `#### Scenario:`；同一个名字贯穿 PRD、规格、验收测试、人工验收 | case、test case |

## 2. 事件类型（`contracts/events/`，过去时命名，25 种）

`goal.received` `agent.turn.started` `agent.tool.called` `agent.tool.returned` `agent.decision` `agent.turn.failed` `policy.allowed` `policy.rejected` `task.created` `outbox.enqueued` `outbox.dead` `worker.started` `worker.output` `worker.exited` `task.evidence` `review.started` `review.passed` `review.rejected` `timer.fired` `budget.exhausted` `guard.escalated` `worker.progress` `operator.kill` `goal.finished` `goal.stopped`

（设计稿 §6 的 22 种 + `outbox.dead` + `guard.escalated`（设计稿 §11.1「每一步都写事件」）+ `worker.progress`（L2 的「有进展」依据）。含义见 C1 `specs/contracts-v1.md`。**审计类事件**（Goal 终态后仍可追加）：`worker.output worker.progress worker.exited task.evidence review.started review.passed review.rejected outbox.dead operator.kill guard.escalated`，及 `kind = stop_worker` 的 `outbox.enqueued`。）

## 3. StopReason（封闭枚举，16 个）

| 取值 | 含义 |
|---|---|
| `kill_switch` | 操作员 Kill |
| `budget_exhausted` | Spent 达到 Budget 任一维度 |
| `worker_timeout` | Worker 超时，重试后仍超时 |
| `worker_crashed` | Worker 非正常退出（或启动失败），重试后仍失败 |
| `scope_violation` | Worker 的改动越出 Task 的 Scope；改动被丢弃 |
| `policy_denied` | 同一阶段第二次被 Policy 拒绝；或 Super-agent 判断需要超出权限的改动 |
| `invalid_decision` | 同一阶段第二次没有给出合法 Decision |
| `agent_step_limit` | 同一阶段第二次超出每轮步数上限 |
| `review_rejected_twice` | 审查拒绝，重试后仍被拒绝 |
| `replan_exhausted` | large 工作流 replan 用尽后仍失败 |
| `untrusted_instruction` | 识别到不可信内容驱动的越权意图 |
| `bad_input` | 输入本身无法处理（例如 CI 日志里没有可识别的失败） |
| `llm_unavailable` | LLM 提供商不可用（熔断、重试用尽或推理超时两次） |
| `sandbox_unavailable` | 所需的沙箱等级不可用（例如非 fixture 来源要求 container 而 Docker 不可用），未启动 Worker/Review |
| `runaway_detected` | 防失控守卫判定无进展或空转（设计稿 §11.1）；状态机对它不走 retry |
| `internal_error` | 系统自身不一致（不变量被破坏、级联不收敛、事件投递次数超限等） |

## 4. Check（审查确定性检查，`check_id`，7 项）

| 取值 | 含义 |
|---|---|
| `fresh_clone_tests` | 全新干净副本里打上 diff 后，验收命令全部通过 |
| `scope` | 实际改动路径都在 Task 的 Scope 内，且不触及保护路径 |
| `tests_untouched` | 测试文件未被修改（v1 总是生效） |
| `no_new_deps` | 没有新增依赖 |
| `no_ci_or_lockfile_change` | 没有改 CI 配置或 lockfile |
| `no_skip_only_or_deleted` | skip、only、删除的用例数为 0 |
| `no_secrets_in_diff` | diff 中不含已知密钥或密钥模式 |

## 4b. 守卫检测器（`guard_detector`）

`repeat_tool_signature`（同样的工具调用签名重复 N 次）`phase_reentry`（同一阶段反复进入）`no_progress`（连续 M 轮没有进展）`silent`（连续 S 秒没有任何输出）——L2；`causation_depth`（因果链深度超限）`event_rate`（单 Goal 每分钟事件数超限）`delivery_count`（同一事件投递次数超限）——L3；`resource_cpu` `resource_memory` `resource_pids` `resource_disk` `resource_output`（超出 L0 硬限制）——L0。被 L0、L2 守卫停掉的任务都是 `runaway_detected`，不走 retry；L3 是系统环故障，停为 `internal_error`。

## 5. 限界上下文

`shared-kernel` `orchestration` `reasoning` `execution` `review` `audit` `intake` `control` `infra`（`infra` 放存储、遥测、配置、开关的适配器实现；它不是业务上下文，规则见 C1-ARCH）。
