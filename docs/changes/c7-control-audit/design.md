# C7 control-audit — 设计（r4b2）

标注：**事实**＝设计稿、PRD、C1 v4 或已核对文档写明的；**假设**＝本规格的选择；**待验证**＝开发时实测。逐轮变更见 `reports/planner-response-r4-*.md`、`planner-response-r4b-*.md`；版本坐标：C1 v6、PRD v5，冲突一律以 `phase0/review/amendments-register.md` 的 R1～R50 为准。kill 延迟与 spawn 交错的端到端 chaos 已拆到 `changes/c7b-kill-chaos/`（Q-C7-06）。OpenAPI 的同版本兼容只允许 N7 的三类新增（C1 X-05）：C7 合并后若要给 v1 加状态码或改 `x-min-role`，必须出 v2。

## 1. 对照 `03` §1 原则

| # | 原则 | 涉及？ | 怎么满足 |
|---|---|---|---|
| 1 | 真相只在 Postgres | 是 | API、CLI 不缓存状态；kill 报告从事件流推导（C7-KILL-03）；CLI 的「最后一个 Goal」、待续做的 kill 键只是便利记录 |
| 2 | 一个目标一个推进者 | 是 | kill 只调用 `requestKill`，不推进状态机；状态迁移由持租约的 Scheduler 完成（R4） |
| 3 | Super-agent 只做决定 | 是 | 控制平面只有提交和 kill 两种写操作，都不经过模型 |
| 4 | 分层单向 | 是 | Control 只 import `orchestration/index.ts`、`audit/index.ts`；Intake 只 import `execution/index.ts` 和 `shared-kernel`，经 HTTP 提交；`gate:arch` 检查 |
| 5 | 成熟开源组件 | 是 | Fastify（MIT）；ANSI 着色、Markdown 转义自写（每项几十行）；写入限制层用操作系统自带的 `sandbox-exec`（macOS）/ `bwrap`（Linux） |
| 6 | 出错时安全关闭 | 是 | 鉴权异常 → 401；角色不足 → 403；存储不可用 → 503；审计行写不进去 → 动作回滚；不可信目标在任何副作用之前就拒绝（C7-INT-01）；错误体用 C1 的 `safeErrorMessage` |
| 7 | 15 分钟上手 | 是 | `npm run cli -- local-ci --scenario off-by-one` 一条命令完成 reset、跑测试、提交 |
| 8 | 评测诚实 | 否 | 无 LLM 行为（eval.md） |

## 2. 对照 `03` §5 工程实践

| 实践 | 怎么落实 |
|---|---|
| 5.1 契约优先 | 只实现 C1-CON-12、C1-CON-15 与 C1-CON-05 的事件；C7-API-13 用契约校验每一个实际发出的响应 |
| 5.2 六边形 | HTTP、CLI 是 Control 的入站适配器；GoalService 只依赖端口；Audit 的渲染与校验是纯函数；第 4 节每个端口都有 fake |
| 5.3 小批量 + 开关 | 估计 600 行（不含测试），一次合并；kill chaos 在 `c7b-kill-chaos`（R16 的合并顺序）。**SSE 是 B 级，移到后续 change `c7c-sse`**：v1 的 `/stream` 返回 503，monitor 只用轮询（A 级，C7-API-09）。无新开关 |
| 5.4 可观测与可靠 | 每个请求一个 `request_id`，进日志、span、审计行、错误体；写请求可用同一 `Idempotency-Key` 安全重试 |
| 5.5 ADR | `0009-kill-enqueues-stop-directly`（D-3）、`0010-trace-offline-verify-and-anchor`（D-6），已登记（R6） |
| **5.6 工厂** | 两个装配入口 `src/main.ts`（host + HTTP）和 `src/cli-main.ts` 是唯一调用适配器工厂的地方。C7 交付两个工厂：`ApiClientFactory`（kind：`http`、`fake`），供 CLI 访问控制平面；`CommandRunnerFactory`（kind：`host`、`fake`），供 local-ci 运行验收命令，`host` 内含写入限制层（D-7）；`sandbox` kind（委托容器）由 c6b 注册。C7 消费的其他端口经各自 owner 的工厂创建（`EventStoreFactory`、`SandboxFactory`、`TelemetryFactory`、C1 的五个工厂）。`npm run cli -- factories` 列出两个入口里所有已注册的 kind（C1-ARCH-02 要求，C7-CLI-05） |
| **5.7 开闭** | **关闭面**（本 change 新建，发布后只增不改）：CLI 子命令名、参数名、退出码表（C7-CLI-01）、kill 报告的状态取值、`trace.md` 的章节标题、`verify-trace` 的输出行格式。**扩展点**：CLI 子命令注册表（新命令 = 新注册一行；C8 的 `demo`、`trap` 用这个扩展点）；RBAC 从契约的 `x-min-role` 读取（新增操作不改中间件）；monitor 的事件着色表（新事件类型 = 新加一行，未知类型用默认颜色）；`CommandRunnerFactory`（c6b 的容器运行器 = 新注册一个 kind）。本 change 不修改任何已有实现 |

## 3. DDD

### 3.1 涉及的上下文

| 上下文 | C7 交付 | 与别人怎么交互 |
|---|---|---|
| Control | `src/control/adapters/{http,cli}/`、`src/control/application/rbac.ts`、两个工厂 | 只调 `orchestration/index.ts`（GoalService）和 `audit/index.ts` |
| Orchestration（application） | `src/orchestration/application/goal-service.ts` | C2 EventStore、C3 `mergeBudget`、C1 Flags、Execution 的 `requiredSandbox`、`preflight` |
| Audit | `src/audit/domain/{render,verify}.ts`、`src/audit/application/trace-service.ts` | 只读 C2 的 event-reader |
| Intake | `src/intake/adapters/local-ci/`、`src/intake/application/reset-fixture.ts`、仓库根 `fixtures/` 与 `fixtures/TRUSTED.lock` | C1 `resolveTrustedTarget`、`verifyWorkCopy`；`CommandRunnerFactory`；经 HTTP 提交（不直接调 Orchestration） |

**C7a 的独立装配**（R16 的顺序下 C7a 先于 C6 合并）：C7a 的验收只用 C2 存储、C4 Scheduler/Dispatcher 与 **C4 的 fake 执行器**、C5 scripted 运行时、`CommandRunnerFactory` 的 `host`/`fake`；不依赖 C6 的 mock Worker 与进程生命周期记录器（这两者只在 C7b 使用）。kill 延迟的 chaos 属于独立的 change `c7b-kill-chaos`，C7a 的 gate 不扫描它。`requiredSandbox` 由 C1 以纯函数交付；c6b 之前 container 恒视为不可用，C7a 不调用任何容器预检（C6 U-r4-4），所以 C7a 的生产路径也不依赖 C6。

**防腐层**：测试运行器输出只在 `intake/adapters/local-ci` 里解析（只读 TAP 汇总行 `# fail N`）；Fastify 类型不出 `control/adapters/http`；trace 的 Markdown 只在 `audit/domain/render.ts`。

### 3.2 聚合与不变量

C7 不新建聚合，经 Goal 聚合根的两个命令 `SubmitGoal`、`KillGoal` 改变 Goal（`Goal.create` 由 C3 提供，GoalService 用它组装 `goal.received`）。

| 编号 | 不变量 | 需求 | 验收场景 | 单元测试（D 任务） |
|---|---|---|---|---|
| INV-CTL-1 | 每个被接受的改变状态的请求，恰好一条 `operator_audit` 行，与动作同一事务 | C7-AUD-01 | C7-AUD-01a/b | D4 `audit-tx.test` |
| INV-CTL-2 | Host 校验、鉴权、角色检查通过之前，对业务数据零读零写；唯一例外是 403 之后的一条审计插入 | C7-API-02、03、AUD-02 | C7-API-02b、03b | D2 `rbac-no-store.test` |
| INV-CTL-3 | kill 提交之后，该 Goal 不再入队 `start_worker`；Worker 的启动以执行器在 Goal 行锁下的**最后一次复查**为界（R47、C4-DSP-06a）：复查之前已提交的 kill → 0 次 exec；复查通过之后、放行之前提交的 kill → 至多 1 次 exec，并按 M5 停掉（也可能由停止通道先结束启动器而 0 次 exec） | C7-KILL-01 | C7-KILL-01a、C7-KILL-05a | D4 `kill-no-start.test` |
| INV-CTL-4 | 被拒的提交不留下 artifact 行；未被引用的 blob 字节总量 ≤ 64 MiB，且在租约到期后被回收 | C7-API-04、06 | C7-API-04b、06a | D3 `submit-residue.test` |
| INV-CTL-5 | Goal 一旦对任何读者可见，`goal.received.evidence` 指向的 artifact 都可读；回收永不删除有有效租约或被引用的 blob | C7-API-07 | C7-API-07a | D3 `evidence-visible.test` |
| INV-AUD-1 | 校验结论只取决于事件序列、数据库链头（可选）和外部锚点（可选） | C7-TRC-03 | C7-TRC-03a | D6 `verify-pure.test` |
| INV-AUD-2 | 同一组事件两次渲染，`trace.jsonl`、`trace.md` 逐字节相同（`generated_at` 行除外） | C7-TRC-02 | C7-TRC-02b | D6 `render-deterministic.test` |
| INV-INT-1 | 验收命令退出码为 0 时绝不提交 Goal | C7-INT-03 | C7-INT-03a | D8 `pass-no-submit.test` |
| INV-INT-2 | 信任判定为 `external` 的目标，在宿主上不发生任何副作用（不 reset、不运行任何命令） | C7-INT-01 | C7-INT-01a | D8 `external-no-side-effect.test` |
| INV-INT-3 | 宿主上执行的测试命令只读到经核对的快照，且只能写 scratch 目录；没有写入限制层时不执行（除非显式允许） | C7-INT-02 | C7-INT-02a/b | D8 `host-confinement.test` |
| INV-INT-4 | reset 在调用 git 之前拒绝任何按等价规则（或目标文件系统查找）映射到 `.git` 的路径、符号链接和特殊文件 |
| INV-INT-5 | 锁文件生成器只执行两类命令：`--check` 中与已审查的 `TRUSTED.lock` 完全一致的树；写模式中 `fixtures/APPROVED-COMMANDS.json` 已签发的 argv。漂移在任何执行之前被报告 | C7-FIX-01 | C7-FIX-01a `check-drift-no-exec`、`unapproved` | D8 `lock-exec-authority.test` | C7-FIX-02 | C7-FIX-02b | D8 `reset-no-git-metadata.test` |
| INV-CLI-1 | CLI 打印的事件来源文本不含控制字符和 ESC 序列（CLI 自己的着色除外） | C7-CLI-04 | C7-CLI-04a | D7 `terminal-safe.test` |

## 4. 端口与外部调用的超时、重试、取消、降级

| 端口 / 调用 | 超时 | 重试 | 取消 | 失败或降级 |
|---|---|---|---|---|
| HTTP 读请求 | 10 s 响应上限 | 服务端不重试 | 客户端断开即中止 | 超时 503 |
| HTTP 写请求（提交、kill） | 不受响应上限截断；由存储超时约束，**硬上限 8 s**（语句 5 s + artifact 写 3 s），因此总能在 10 s 停机窗口内结束 | 客户端用同一 `Idempotency-Key` 重试得原结果 | 客户端断开不取消已开始的事务 | 503；结果可经重放查询 |
| `EventStore.createGoal`（含 artifact，R-C7-03） | 5 s | 否 | 否 | 503 |
| `ArtifactStore.put`（写 blob 并取得/续上 10 min 租约，不插行，R-C7r4-01） | 3 s | 否 | 否 | 503；未引用且租约到期的文件由回收清理 |
| `EventStore.requestKill`：登记事务 | 5 s | 否（同键续做） | 否 | 503，不带 `kill_id` |
| `EventStore.requestKill`：逐成员事务 | 每个成员 5 s；HTTP 处理总预算 8 s，超出的成员留给 C4 | 否（C4 对登记超过 1 s 未完成的调用 `resumeKill`，R28） | 否 | 503 带 `kill_id`（未登记完成的部分由 C4 续做） |
| `EventStore.readEvents`（分页 ≤ 500） / `readSnapshot` | 10 s | 否 | 客户端断开 | 503 |
| `EventStore.getArtifact(goal_id, sha)`（C2-A19） | 3 s | 否 | 否 | 503 |
| `recordOperatorAction`（403、trace 导出） | 2 s | 否 | 否 | 403：仍返回 403 并记 `audit_write_failed`；trace：503 |
| C1 `requiredSandbox` | 同步纯函数 | — | — | — |
| 容器预检（c6b 注册；v1 不存在） | 5 s | 否 | 否 | v1 恒视为不可用 → `stopped(sandbox_unavailable)`（API）/ 退出 4（local-ci） |
| `createGoal` 遇 `artifact_missing`（R43） | 计入写请求的 8 s | 重新 `put` 一次、重试一次 | 否 | 仍失败 → 503 |
| `CommandRunner.run`（host：快照导出、启动器复核、写入限制层） | 导出 30 s；命令 300 s | 否 | Ctrl-C 杀进程组 | 导出 IO 失败 → 退出 2；快照复核不符（执行前或执行后）→ 按 external、退出 4（C1-CON-15、R44b）；没有限制层或自检失败 → 退出 4 |
| C1 `resolveTrustedTarget`、`snapshotWorkCopy`、`verifyWorkCopy` | 清单读取 ≤ 64 KiB；快照复制与按实际内容求树哈希 30 s | 否 | — | 判为 `external` |
| `resetFixture` | 60 s | 否 | Ctrl-C：临时目录在所属进程消失后由下次 reset 清理 | 退出 2 |
| `fixtures:lock`（锁文件生成与核对） | 120 s | 否 | — | 非零退出 |
| `ApiClient`（CLI） | 读 10 s、写 20 s | 提交、kill 网络错误或 503 时同键重试 ≤ 3 次（0.5/1/2 s）；读不重试 | Ctrl-C → 130 | 不可达 → 7 |
| trace 文件写入（CLI 本地） | 无 | 否 | Ctrl-C | 先写临时文件再 rename；失败退出 1 |
| Telemetry | 不阻塞 | — | — | console/none |

## 5. 关键决定（五问）

### D-1 HTTP 框架
1. **问题**：9 个操作、鉴权、超时、优雅停机，且错误体不能泄露内部信息。
2. **方案**：(a) `node:http` 手写：路由、body 限制、超时、关闭都要自己写；(b) **Fastify**（选，MIT，内置 `bodyLimit`、`requestTimeout`、钩子、`close()`；关闭其自带 ajv，统一走 C1 写入管线）；(c) Hono：Node 下的停机适配要多验证。【待验证】Fastify 版本与 Node 26。
3. **数据流**：`onRequest`：生成 `request_id`、开 span、Host 校验 → 鉴权 → 角色检查（403 时写审计行）→ 处理 → 统一错误映射 → `X-Request-Id`。
4. **失败**：未捕获异常 → 500 `internal error`；body > 6 MiB → 400。
5. **验证**：C7-API 场景；证明不了高并发性能。

### D-2 token 鉴权
1. **问题**：常数时间比较、先 sha256；「哪个角色匹配」不能经时序泄露（设计稿 §5.1）。
2. **方案**：启动时只保留三个 token 的 sha256；请求时对 Bearer 值算 sha256，**与三个哈希都做 `timingSafeEqual`**（不提前返回）。逐个比较匹配即返回会泄露时序；HMAC 等价但多一个密钥。不接受查询参数和 cookie 中的 token。
3. **数据流**：`Authorization` → sha256 → 3 次比较 → 角色或 401 → 读契约 `x-min-role` → 403 或放行。
4. **失败**：任何异常 → 401。401 不写审计行（防匿名刷库）；403 写一行，写失败仍返回 403。
5. **验证**：C7-API-02、03；用注入的比较函数计数，不做时序统计。

### D-3 kill：只经 `requestKill`，以 `kill_id` 去重
1. **问题**：PRD M5：从该 Goal kill 事务提交到其最后一个 Worker 进程组消失，≥ 20 次 p95 ≤ 3 s、单次 ≤ 3.5 s，含忽略 SIGTERM 的 Worker；全局 kill 从成员集登记提交起 ≤ 5 s。只靠状态机路径时延迟不可控。
2. **方案**（R4、R7）：C7 只调用 C2 的 `requestKill(target, actor, kill_id, {audit})`：同一事务里置 `kill_requested`、追加 `operator.kill{scope, request_id, kill_id}`、为每个「已入队 `start_worker`、没有 `worker.exited`」的 Worker Task（**含已领取未 spawn 的，以及 Goal 已终态但 Worker 仍未确认退出的**）入队 `stop_worker:<task_id>:kill{reason: kill, grace_ms: 2000}`、写审计行、`NOTIFY commands_ready`。`kill_id = killId(tenant, Idempotency-Key)`（C1）；同键重试就是续做；同键不同目标或不同操作者 → 409。C3 统一出口和 C4 `emergencyStop` 产出同一个 kill 键，自动去重；进行中的普通停止在 kill 到来时宽限缩到 ≤ 2000 ms（C4-DSP-07）。全局 kill 的成员集以 `kill_id` 为主键登记，**C4 每轮对未完成的成员集调用 `resumeKill`**，所以客户端不重试也会完成。**PRD 的 2 s 宽限取代设计稿 §9.4 的 5 s**（5 s 只用于非 kill 停止）。
3. **数据流**：`POST /kill`（带 `Idempotency-Key`）→ GoalService.kill → `requestKill` → 202 `{accepted, request_id, kill_id[, goal_ids]}`。Dispatcher 300 ms 内领取 kill 键（C4-KILL-01）→ SIGTERM → 2 s → SIGKILL（C6）。spawn 竞态按 R1 与 C4 的两段式启动：kill 先提交 → `beginSpawn` 在 Goal 行锁下看到 `kill_requested`，不写意图、不 spawn；意图已落盘、尚未放行时 kill → 放行前的复查看到 kill，结束启动器，Worker 从未 exec，记 `cancelled`（C4-DSP-06 第 3 行）；已放行之后 kill → 按 2 s 宽限停止，记 `killed`。
4. **失败**：部分失败 → 503 带 `kill_id`，同键重试或等待 C4 续做；没有宿主在运行 → kill 键留在 outbox，CLI 在 15 s 后把未确认项标 `unknown`、退出 11。
5. **验证**：C7-KILL-01..03（本 change，用 C4 fake 执行器）；C7-KILL-04、05（`c7b-kill-chaos`，≥ 20 次，C6 mock Worker；R47 的三个时序为 05a、05b、05d）。**计时口径**：每个 Goal 的起点取 C2 测试钩子 `afterKillMemberCommit(goal_id)` 在该成员事务提交后记录的数据库时间（R-C7r4-05）——单目标与全局 kill 的每个成员都用它，因此不会把全局请求里先处理的成员的等待时间漏掉；`operator.kill.ts` 在事务内写入，只用作「不晚于提交」的对照。终点取 C6 进程生命周期记录器的退出时刻。p95 取升序第 ⌈0.95 n⌉ 个样本。容器口径（`docker stop -t 2`）随 c6b 补测（R15 已登记为缺项）。

### D-4 提交管线与证据的可见性
1. **问题**：被拒的提交不能留下 artifact 行或不受限的文件（r1 C-4）；Goal 一旦可见，证据必须可读（r2 C-3）；而且回收不能删除一个即将被引用的 blob（r3 两份审计 N-C1/N-I2：复用一个已过期的孤立 blob 时，回收可能在 Goal 提交前删掉它）。
2. **方案**：(a) 先 put artifact 行再准入：残留行；(b) 先提交 Goal 再发布文件：证据暂时不可读；(c) 先写 blob、再在 Goal 事务里插行（R27），**加上 blob 租约**（选，R-C7r4-01）：`put(bytes)` 在一个按 sha256 加咨询锁的短事务里插入或续上 `blob_leases(sha256, leased_until = now + 10 min)`，然后确保文件存在（缺失就写入）；回收在同一把咨询锁下，只删除「没有 artifact 行引用、且租约已过期」的 blob，并在持锁期间完成 unlink。于是：put 先拿到锁 → 租约有效，回收跳过；回收先拿到锁 → 文件被删，随后 put 发现文件缺失就重写。**引用提交时的最终仲裁**（R43）：`createGoal` 在事务里对每个 sha256 取同一把锁，核对文件存在、内容哈希正确，然后才插入 artifact 行。所以回收要么发生在此之前（文件不在 → `InvalidEvent{artifact_missing}`，GoalService 重新 `put` 一次再提交，仍失败 → 503），要么发生在提交之后（已有行引用，不会被删）。租约只用来避免过早回收，正确性来自这把锁和存在性核对，不依赖「8 s 一定在 10 min 内」这类时间假设。
3. **数据流**：原始校验 → `request_hash = requestHash(body)`（C1）→ `mergeBudget` → `resolveTrustedTarget`（服务端解析 `origin`、`manifest_sha256`、`argv_sha256`；外部目标的 `argv_sha256` 为 null，R-C7r4-04）→ `requiredSandbox` → 需要容器时 `preflight`（5 s）→ 快速容量检查 → 脱敏日志（以及可选的 `worker_output`）→ `ArtifactStore.put`（续租）→ `createGoal({draft: Goal.create(...), artifacts: [{kind, sha256}], audit, stopped_draft?}, {max_active})`。
4. **失败**：put 之后、提交之前崩溃 → 只剩一个租约会到期的未引用 blob，由回收处理；`createGoal` 被拒 → 同上；未引用字节总量超过 64 MiB → `put` 抛 `StoreUnavailable`，返回 503。
5. **验证**：C7-API-04b、05a、06a、07a（`reuse-orphan`、`lease-expiry`、`lease-expiry-twice` 三行覆盖复用、跨租约到期与重试仍失败）；证明不了磁盘满时的行为（返回 503）。

### D-5 跟随 Goal：轮询与排空规则（SSE 移出）
1. **问题**：monitor 是演示视频拍的窗口，A 级；SSE 是 B 级（设计稿 §16.1）。r3 两份审计都指出 A 级 change 不应强制交付 B 级的 SSE（H-05）。终止条件必须在中断重启后仍然正确。
2. **方案**：(a) SSE 为主、轮询降级：A 级 change 背上 B 级交付；(b) **只交付轮询，SSE 移到后续 change `c7c-sse`**（选）：v1 的 `/stream` 返回契约里已有的 503；(c) WebSocket：多一个协议。
3. **数据流**：monitor 从 `after=0` 读起，满页立即续页，否则每 1 s 轮询 `/events?after=<last>&limit=500`；**排空状态始终从已读的全部事件重建**（是否已终态；哪些已入队 `start_worker`/`run_review` 的 Task 还没有结果），所以中途重启 monitor 也能正确结束。**排空规则**：已终态后，当每个这样的 Task 都有 `worker.exited` 或 `review.*`，或距终态事件的 `ts` 满 5 s（数据库时钟），结束。
4. **失败**：API 不可达时每 1 s 重试，30 s 后退出 7。
5. **验证**：C7-API-09a。c7c-sse 将来复用同一个排空函数。

### D-6 trace：三种链头
1. **问题**：PRD M4：修改一行、删除中间一行要报第一处坏序号（C1 v4：报**实际存在的**第一个坏事件，删除第 17 条时报 18）；截断尾部只有用外部保存的链头才能发现；要区分「事件末行」「数据库链头（goals 行的 `last_seq/last_hash`）」「外部锚点」。
2. **方案**：(a) 只在服务端校验：评委只能相信服务端；(b) 只给离线工具：服务端给不出即时状态；(c) **两者都有，CLI 以本地复算为准，并分别比对三种链头**（选）。
3. **数据流**：服务端在一个只读快照里读事件和数据库链头，`verifyChain(events, dbHead)`（C2）；返回的 `chain.head/head_seq` 是**数据库链头**，`chain.length` 是返回的事件数（R-C7r4-03）；支持 `?expect_head=&expect_seq=`。CLI `trace` 写 `trace.jsonl`、`trace.head.json`（`{db_head, db_head_seq}`）和 `trace.md`，打印 `chain head: <末行 hash> (seq, length)`——这是操作员应外部保存的锚点；数据库链头与末行不同时，另打印 `database head: …`。`--verify` 本地复算后依次比对：末行 vs 数据库链头、末行 vs `--expect-head`、本地结论 vs 服务端结论。
4. **失败**：完整性失败退出 5；输入文件错误退出 2。
5. **验证**：C7-TRC-01a、02a、03a、03b。证明不了防得住能同时改事件、数据库链头和外部锚点的人（THREAT-MODEL 已知限制）。

### D-7 local-ci：信任先行、快照执行、写入限制
1. **问题**：验收命令是 fixture 里的代码，在提交 Goal、经过 Policy 之前就会在宿主上运行。r3 两份审计指出：只核对已提交树（`HEAD^{tree}`）不能防磁盘上的改动和核对后的替换；reset 在校验内容之前就把 fixture 文件交给 git，git 可能读到 fixture 夹带的 `.git` 管理数据。
2. **方案**：(a) 服务端收到场景名后自己跑：控制平面执行 fixture 代码；(b) 一律容器：评委机器可能没有 Docker（PRD 上手要求），且 c6b 未交付；(c) **信任先行 + C1 的 `snapshotWorkCopy` 按实际内容建只读快照 + 两段式启动器在放行后、exec 前对快照 `verifyWorkCopy` + 操作系统写入限制层**（选，R44；C7a 先于 C6 合并，所以按同一顺序自己实现，不调用 C6 的 `runTrustedCommand`）。写入限制层用 macOS `sandbox-exec`（PM 已在本机实测它能把写入限制在指定目录，见 `phase0/REPORT.md`「开发启动与权限实测」；Apple 已标为弃用，但仍可用）和 Linux `bwrap`；都不可用时**默认拒绝**（`03` §1 第 6 条），由显式的 `CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED=true` 放行（只对可信 fixture，打印警告），以便没有 bwrap 的 Linux 评委仍能跑 quickstart。
3. **数据流**：解析请求 → 读清单字节（不跟随符号链接）→ C1 `resolveTrustedTarget` → external 或需要容器 → 立即退出 4（不 reset、不运行）→ `resetFixture`：调用 git 之前，按**等价规则**（NFC、删除 Git `core.protectHFS` 忽略的码点、去结尾点与空格、大小写折叠、NTFS 短名）拒绝任何映射到 `.git` 的路径组件，复制之后再在目标文件系统上查找 `.git` 一次（由文件系统自己的大小写与规范化规则判定），命中即拒绝；git 的 hook、fsmonitor、系统与全局配置全部禁用 → `snapshotWorkCopy(workCopy, …, "base")`：不复制 `.git/`、拒绝符号链接、按复制后的实际内容求树哈希、等于 `base_tree` 才接受、整份只读（不再使用 `HEAD^{tree}`）→ 启动器（在写入限制层内）收到放行信号后、exec 前对快照 `verifyWorkCopy`，不符即不启动 → exec 核对过 `argv_sha256` 的 argv，cwd 为快照 → 运行后再 `verifyWorkCopy` 一次 → 写预检生命周期记录 → 组装最终请求体并提交（或 `--prepare-only` 写文件）。
4. **失败**：清单无效、场景未知或有歧义、文件参数无效、Git 管理名 → 退出 2；external、需要容器、`snapshotWorkCopy`、启动器的 `verifyWorkCopy` 或**执行后**的 `verifyWorkCopy` 不符 → 退出 4（按 external 处理，结果丢弃，C1-CON-15 v6.2、R44b ②）；超时 → 退出 2；没有限制层或自检失败 → 退出 4。
5. **幂等键**：`lci-` + `sha256hex(request_hash ‖ "\n" ‖ run_label)` 前 40 位；**同一最终请求体且同一 run label** 才重放。最终请求体的生成顺序：捕获输出 → 脱敏 → 按 UTF-8 字节保留最后 1 MiB → 从最终日志提取 TAP 失败数 → 组装（`--evidence-file`/`--objective-file`/`--worker-output-file` 分别替换对应部分，三者可以和 `--run-label` 同时使用）。
6. **`bad_input` 在哪里出现**：CLI 本地拒绝（退出 2、3、4）不建 Goal；API 非法请求 → 400 不建 Goal；只有 Goal 建立后由 Super-agent 判断日志里没有可处理的失败，才以 `stop(bad_input)` 结束（C3/C5）。
7. **锁文件生成器的执行授权**（r4b 复核 ①② 4b-C1/4b-C2）：待生成的锁不能给自己授权。`--check` 先做不执行任何 fixture 代码的纯计算（清单哈希、`base_tree`、经 `applyFixturePatches` 得到的 `trusted_trees`），与已审查、已提交的锁比对；任何漂移都在执行之前失败。全部一致时，才以这份已提交的锁为依据、走 C7-INT-02 的路径运行验收命令并比对 `expected`。写模式只执行 `fixtures/APPROVED-COMMANDS.json` 中由维护者签发的 argv（每条带 DECISIONS 里的 `H-` 编号）；执行仍走同一条受限快照路径（只写 scratch、无网络）。
8. **快照复核失败的结果**（R44a、R44b）：权威复核在启动器里；失败时不 exec，经管道回报 `snapshot_mismatch`，CLI 按 external 处理（不建 Goal、退出 4），验收断言「放行 1 次、exec 0 次」。执行后（进程组确认为空之后）的复核不符同样按 external 处理、退出 4，结果丢弃，验收断言「exec 1 次、没有请求」（`tamper-during-run`）。exec 次数一律按 C6-TR-12 定义的「已实际 exec」记录计，不按「已通知 exec」记录计（接缝 S5）；kind 名以 C6 为准。
9. **验证**：C7-FIX-01..02、C7-INT-01..06。证明不了：限制层只管写与网络，不管读（读到的只是只读快照和公开的系统文件）；启动器复核与 exec 之间仍有微秒级窗口，只有同一用户的其他进程能利用它（SAFETY.md 写明）。等价规则以 Git 自身的 `protectHFS`/`protectNTFS` 为准；文件系统查找兜底未列入规则的平台差异。

### D-8 CLI 退出码与终端安全
1. **问题**：C8 的 demo、onboarding、Trap 运行器靠退出码判断结果；事件文本是不可信内容，可被 ESC 序列利用。
2. **方案**：(a) 只用 0/1：脚本无法区分结果；(b) **固定退出码表，写进 `--help`，属于关闭面**（选）；(c) 只输出 JSON：可加 `--json`，但不替代退出码。终端：**剥离 C0/C1 控制字符和 ESC 序列，每条摘要截断 160 字符**（不选原样打印，也不选转义成可见形式：可读性差）。
3. **数据流**：API 响应或事件 → 映射退出码；事件文本 → 剥离 → 截断 → 着色（TTY 且未设 `NO_COLOR`，或 `FORCE_COLOR=1`）。守卫事件（`guard.escalated`）和 `runaway_detected` 的停止用单独的醒目颜色和前缀 `[guard]`。
4. **失败**：表外情况一律 1 并打印 `unexpected`；剥离函数异常 → 只打印事件类型。
5. **验证**：C7-CLI-01、03、04。

### D-9 审计行与动作同一事务
1. **问题**：设计稿 §9.1 用 `operator_audit` 防抵赖；分两次写会留下「做了没记」或「记了没做」。
2. **方案**：(a) 先写审计再做动作：记了没做；(b) 先做动作再写审计：做了没记；(c) **`createGoal`、`requestKill` 接受 `audit` 参数，同一事务插入**（选，A7-2）。trace 导出的审计行单独写，写失败返回 503；403 的审计行在拒绝之后写，写失败仍返回 403。
3. **含义**：`goal_submit`＝Goal 已创建；`goal_submit_replay`＝返回已有 Goal；`goal_kill`＝该 Goal 的 kill 已提交；`goal_kill_not_found`；`kill_global`＝全局 kill 成员集已登记（每个 Goal 是否完成以其 `operator.kill` 为准）；`<op>_denied`；`trace_export`。
4. **失败**：动作回滚则审计行不存在。
5. **验证**：C7-AUD-01、02，C7-TRC-01b。

### D-10 守卫介入的呈现（设计稿 §11.1，R8）
1. **问题**：升级阶梯（warn → 收窄工具 → abort → SIGTERM 5 s → SIGKILL → 吊销租约 → stopped）每一步都写 `guard.escalated`；操作员要能在 monitor 和 trace 里看出「守卫介入了、在哪一级、因为哪个检测器」，以及 `runaway_detected` 不是普通崩溃。
2. **方案**：(a) 只在事件表里照常列出：容易淹没在 `worker.output` 里；(b) **monitor 用 `[guard]` 前缀和单独颜色；`trace.md` 增加固定章节 `## Guard interventions`，按时间列出每次升级（level、detector、observed/threshold、task、turn），没有介入时写 `none`**（选）；(c) 单独的守卫报告命令：多一个关闭面，没有必要。
3. **数据流**：只读 `guard.escalated` 与 `goal.stopped`，C7 不判断守卫逻辑（C3/C4 负责）。
4. **失败**：未知的 `guard_level`/`guard_detector`（契约升级后）按原值显示，不报错。
5. **验证**：C7-TRC-02c、C7-CLI-03a。

## 6. 对外依赖清单（D0 裁决 Q-C7-D-04：开发者在本目录内即可核对，不必读工作目录外的文件）

原文在 `phase0/review/register-updates-c7.md`（R-C7-xx）与 `register-updates-r4-c7.md`（R-C7r4-xx）；Planner 合并进 `amendments-register.md` 后以登记表为准。下表是 C7 实现时依赖的摘要。D0a 核对「是否已被 owner 吸收」时，以对方规格的现文为准，不以本表为准。

| 编号 | owner | 必须？ | 内容摘要 | C7 中依赖它的位置 |
|---|---|---|---|---|
| R-C7-01 | C2 | 必须 | 终态但仍有未退出 Worker 的 Goal 也入队 `stop_worker:<t>:kill`，终态字段不变；全局成员集 = 非终态 Goal ∪ 这类终态 Goal（登记表 R28 已采纳） | C7-KILL-01a `terminal-live`、02a |
| R-C7-02 | C2 | 必须 | 同一 `kill_id` 但目标或角色不一致 → `IdempotencyConflict`（C7 映射为 409） | C7-KILL-01b、02b |
| R-C7-03 | C2 | 由 R27 与 R-C7r4-01 细化 | 先 `put` 写 blob，再在 Goal 事务里插 artifact 行；暂存区方案（A7-19）作废 | C7-API-04、06、07 |
| R-C7-04 | C2、C1 | 必须 | `createGoal` 的 `stopped_draft`：同一事务追加 `goal.stopped(sandbox_unavailable)` | C7-API-12a |
| R-C7-05 | C2 | 必须 | 全局 kill 的登记事务对全部成员置 `kill_requested`（登记表 R28 已采纳；按 goal_id 升序加锁，R-C7r4-13） | C7-KILL-02b `no-spawn-after-registration` |
| R-C7-06 | C4 | 必须 | 两个钩子支持暂停；`scheduler` 就绪的定义 | C7-KILL-05、C7-API-10a |
| R-C7-07 | C6 | 必须 | 进程生命周期记录器对测试可读；`preflight(kind, {deadline_ms})`；审查进程收到 kill 后 2 s 内结束，并写 `review.rejected{outcome: cancelled}` | C7-KILL-04、05（C7b）；C7-API-12a；C7-KILL-03a `reviewing` |
| R-C7-08 | C1 | 必须 | `CIMEDIC_API_URL`、`CIMEDIC_TEST_TRIGGER_TIMEOUT_S`；`src/cli-main.ts` 作为第二个装配入口 | C7-CLI、C7-INT-02a |
| R-C7-09 | C8 | 必须 | C8-FIX-00 的 fixture 仓库与 reset 实现交给 C7a | C7-FIX-01、02 |
| R-C7-10、11 | PRD、GLOSSARY | 建议 | 命令名统一、术语收录 | — |
| R-C7r4-01 | C2 | 必须 | blob 租约：`put` 与回收用同一把按 sha256 的咨询锁 | C7-API-07a `reuse-orphan` |
| R-C7r4-02 | C2 | 必须 | `createGoal({draft, artifacts: [{kind, sha256}], audit, stopped_draft?})` | C7-API-04、12 |
| R-C7r4-03 | C1 | 必须 | trace 的 `chain.head` 为数据库链头；kill 的 409、`/readyz` 的 403、v1 的 `/stream` 503 | C7-TRC-01a、C7-KILL-01b、C7-API-02b、09a |
| R-C7r4-04 | C1 | 必须 | 外部目标的 `acceptance.argv_sha256` 为 null | C7-API-12a |
| R-C7r4-05 | C2 | 必须 | 测试钩子 `afterKillMemberCommit` | `c7b-kill-chaos` 的计时口径 |
| R-C7r4-06 | C1 | 必须 | 配置键 `CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED` | C7-INT-02b |
| R-C7r4-07 | C1、C3、C6 | 必须 | `worker_output` 证据与 `goal.received.mock_output` | C7-INT-06a、C7-API-04b |
| R-C7r4-08 | C8 | 必须 | Trap 运行的重放前提；附录 A 的场景已交付 | C7-INT-05、06 |
| R-C7r4-09 | Planner | 必须 | 后续 change `c7c-sse` | C7-API-09 |
| R-C7r4-10 | C4 | 必须 | fake 执行器的 `cooperative`/`stubborn` 模式与审查结果 | C7a 的全部端到端验收 |
| R-C7r4-11 | GLOSSARY | 建议 | 术语收录 | — |
| R-C7r4-12 | C6 | 必须 | mock 的 `patch` 模式调用 C7a 的 `applyFixturePatches`，不另写打补丁的实现 | C7-FIX-01 |
| R-C7r4-13 | C2 | 必须 | 全局 kill 的登记事务按 goal_id 升序锁成员的 Goal 行，与单目标 kill、`beginSpawn` 的锁顺序一致 | C7-KILL-02 |
| R-C7r4-14 | Planner（ADR） | 必须 | ADR 0009 的停止键改为 `stop_worker:<task_id>:kill`；ADR 0010 的 Confirmation 加入「数据库链头与事件末行不符也报 `head_mismatch`」 | C7-KILL-01a；C7-TRC-03a |
| R-C7r4-15 | Planner（PRD §5） | 必须 | 合并顺序写成 C4、C5 → C7a → C6 → C7b → C8 | proposal、tasks |
| R-C7r4-16 | C2 | 必须（重申） | C2 现文中的暂存方案、「终态不入队」「登记不改 Goal」已被 R27、R28 取代，C2 第 4 轮修改；C7 不按旧文实现 | C7-API-04、07；C7-KILL-01、02 |
