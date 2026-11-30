# C2 event-store — 设计（v3）

标注：**事实**＝设计稿、C1 v3 或已核对文档里写明的；**假设**＝本规格的选择；**待验证**＝开发时实测。登记表编号（R1～R21、C4-A10 等）见 `phase0/review/amendments-register.md`。

## 1. 对照 `03` §1 原则

| # | 原则 | 涉及？ | 怎么满足 |
|---|---|---|---|
| 1 | 真相只在 Postgres | **是（核心）** | 事件、Goal、Task、租约、定时器、命令、kill 登记、投递计数全部落库；goals/tasks 列是投影，终态投影与终态事件在提交时双向核对（C2-PORT-04） |
| 2 | 一个目标一个推进者 | **是** | 租约 + epoch fencing（C2-LEASE）；检查与写入同事务、持有租约行锁 |
| 3 | 只做决定；不审自己；两审 + gate | 间接 | 命令只有三种（`kind` CHECK 约束）；kill 后只能入队停止命令、`beginSpawn` 拒绝（C2-CMD-06、09）；结果事件只能由对应种类的执行器以当前令牌写入（C2-PORT-05） |
| 4 | 分层单向 | 是 | 端口在各上下文 `ports/`，实现在 `src/infra/store/`；只有工厂模块和装配入口 import 具体适配器（C1-ARCH-02） |
| 5 | 成熟开源、MIT 兼容、钉死 | 是 | `pg`（MIT）；Postgres 镜像按 digest 钉死 |
| 6 | 出错时安全关闭 | 是 | fencing 失败即回滚；同键不同内容即报错；结构字段含密钥即拒绝；宿主在迁移不齐、角色不安全时拒绝启动；错误只带安全的关联字段（C2-PORT-02） |
| 7 | 15 分钟跑起来，合成数据 | 部分 | A 级 quickstart 需要 Docker 起 Postgres；「只装 Node」路径归 c2b（偏离，写进 REPORT，与 C1 v3 design 一致）；测试只用合成数据与一次性数据库 |
| 8 | 评测诚实 | 否 | 无 LLM 行为 |

## 2. 对照 `03` §5 工程实践

| 实践 | 怎么落实 |
|---|---|
| 5.1 契约优先 | 端口先于实现；同一套契约测试跑 `[postgres]` 与 `[fake]`（portable 子集）；错误码、超时、可重试性、取消见第 4 节 |
| 5.2 六边形 | 端口在使用它的上下文；内存 fake 在 `src/infra/store/fake/`，供 C3/C4 的 application 测试使用 |
| 5.3 小批量 + 开关 | 估计 Postgres 适配器 + 迁移 ≈ 650 行、shared-kernel ≈ 150 行、fake ≈ 200 行，共约 1000 行，超过 600 行。**不拆**，理由：同一套契约测试必须在同一提交上同时验证 Postgres 与 fake（C2-PORT-01）；若先合 fake 再合 Postgres，第一次合并里所有 `[postgres]` 场景都无法通过 `test:contract` 与 `scenario-map`（C1-GATE-04）。补偿：开发报告按「shared-kernel / 端口与工厂 / Postgres / fake」分节给 diff 行数，审计按节审，A1 时间盒按 `03` §14 的 45 分钟 × 2 申请（写进 REPORT）。SQLite 已移出（c2b），是本轮最大的减量。无运行时开关（后端由 `CIMEDIC_STORE` 选择，经工厂） |
| 5.4 可观测与可靠 | 每个端口方法一个 span（`store.<method>`，属性 `goal_id`、`tenant_id`、`backend`）；语句与事务超时；所有写入幂等或带令牌 |
| 5.5 ADR | ADR-0001（Postgres 为主）、ADR-0002（每目标序号）、ADR-0003（transactional outbox）、ADR-0009（kill 直接入队）、ADR-0010（轨迹锚定）、ADR-0012（spawn 意图，Planner 起草） |
| 5.6 工厂 | `EventStoreFactory.create(kind, config)`：显式注册表（`postgres`、`fake`）；未知 kind（含 c2b 交付前的 `sqlite`）→ `factory_unknown_kind`；配置不合法 → `factory_invalid_config`；生产 profile 请求 `fake` → `factory_fake_in_production`；`create()` 不做 IO，连接池与 LISTEN 连接在 `start()` 中建立，`dispose()` 关闭它们（C2-FACT-01） |
| 5.7 开闭 | 本 change 用到的扩展点：(1) 工厂注册表——c2b 只新增一行注册和一个目录，不改 C2 代码；(2) 迁移只增不改——`0001_init.sql` 合并后不可修改，任何后续表结构变化为新迁移文件（C1-GATE-09）；(3) 事件与命令的类型集合来自 C1 契约，新增类型不改存储代码（入口矩阵按「事件类型 → 入口类别」表驱动，表在 `src/infra/store/common/entry-matrix.ts`，新增类型只加表项）。本 change 没有修改任何已有实现（首次交付） |

## 3. DDD：聚合、不变量、加锁顺序

C2 是 **Goal 聚合的仓储**，负责持久化层面的不变量：

| 编号 | 不变量 | 测试 |
|---|---|---|
| INV-C2-1 | 每个 Goal 的 `goal_seq` 从 1 起连续，`last_seq`、`last_hash` 是链尾 | C2-SEQ-01、C2-CONC-01 |
| INV-C2-2 | 一个写事务只锁、只改一个 Goal；跨 Goal 操作（全局 kill 的成员处理）逐 Goal 各开事务。**唯一例外**（R28、R37）：全局 kill 的登记事务先取各租户的准入锁，再按 `goal_id` 顺序锁住全部成员 Goal 行，只把 `kill_requested` 置 true（终态成员也置），不追加任何事件、不改其他列——这样「kill 已生效」只有一个信号 | C2-TX-01、C2-KILL-02 |
| INV-C2-3 | 事件 `idem_key` 在 Goal 内唯一且同键同指纹；命令按 R2 的四种键唯一 | C2-IDEM-01、C2-CMD-08 |
| INV-C2-4 | 事件表与审计表只追加 | C2-PRIV-01、C2-AUD-01 |
| INV-C2-5 | Goal 终态与终态事件一致：有 `goal.finished`/`goal.stopped` 当且仅当投影为对应终态，原因字段一致，至多一个终态事件；终态后只接受审计类事件 | C2-PORT-04、C2-TERM-01 |
| INV-C2-6 | `kill_requested` 之后（单 Goal kill 事务或全局登记事务提交），该 Goal 不能再入队非停止命令，`beginSpawn` 拒绝 | C2-CMD-06、C2-CMD-09、C2-KILL-02 |
| INV-C2-7 | 一条命令同一时刻至多一个有效领取；只有该命令种类、以有效令牌、按 R3 规则才能写结果或改变命令状态 | C2-CMD-02、C2-PORT-05 |
| INV-C2-8 | 持有名额的 `start_worker` 数 ≤ 上限；名额只在该 Task 的 `worker.exited` 写入时释放（无启动痕迹而 `dead` 时，不论 `error_code`，存储在同一事务里自己写这条 `worker.exited{crashed}`，R39、R39a）；所以进程可能存活时名额从不释放 | C2-CMD-04 |
| INV-C2-9 | 命令尝试次数 ≤ 4，显式失败与领取过期都计数 | C2-CMD-05 |

**事务与聚合**：outbox、kill 登记、投递计数是 Goal 聚合「已决定的副作用意图」与运行记录的持久化部分（transactional outbox）；结果事件与命令状态同事务提交只改一个 Goal 的事件流及其命令行。

**统一加锁顺序**（所有写事务）：① advisory lock（`admission:<tenant>` 按 `tenant_id` 升序、`bulkhead:start_worker`、`blob:<sha>`）→ ② Goal 行（多行时按 `goal_id` 升序）→ ③ 租约行（推进单元开头只做**不加锁**的读；提交前检查对租约行加 `FOR SHARE`、持到提交；`acquireLease` 先锁 Goal 行再锁租约行；`renewLease`、`revokeLease`、`takeOverForKill` 只锁租约行，后者另终止卡住的后端）→ ④ 命令行 / 定时器行 / 投递计数行 / 死信行。没有任何事务持有后一级的锁再去申请前一级，所以不会成环（D-4、D-12，R37、R38）。领取事务只取 ① 和 ④。全局 kill 的登记事务取 ① 的全部准入锁和 ② 的全部成员行；单 Goal kill 与 `beginSpawn` 只锁一个 Goal 行、不取准入锁。

## 4. 端口的超时、重试、取消、降级

所有方法接受可选 `AbortSignal`。**取消**：提交请求发出前取消 → 回滚，抛 `Aborted`；提交请求已发出、结果未知（连接断开）→ 抛 `StoreUnavailable{commit_unknown: true}`，调用方用幂等读查证后再决定。

| 方法 | 超时 | 可否自动重试 | 失败时 |
|---|---|---|---|
| `withGoalTx` | 语句 5 s；事务内空闲 10 s；等锁计入语句超时 | 否（调用方整体重来；游标未动） | 具名错误；`fn` 的错误原样抛出 |
| `appendCommandEvents` | 同上 | 是（幂等键 + 令牌） | `StaleClaim`、`EntryNotAllowed`、`GoalTerminal` |
| `createGoal` | 同上 | 是（`(tenant, source, external_ref)` + `request_hash`） | `TooManyActiveGoals`、`IdempotencyConflict`、`InvalidEvent{artifact_missing, evidence_mismatch}` |
| `requestKill` / `resumeKill` | 每个 Goal 事务 5 s | 是（`kill_id` 幂等） | 部分完成 → `StoreUnavailable{partial: true, kill_id}` |
| `listIncompleteKills`、读方法 | 5 s（快照每页 5 s） | 是 | `StoreUnavailable` |
| `acquireLease` / `renewLease` / `releaseLease` | 5 s | acquire、release 可重试；renew 失败视为失去租约 | — |
| `claimCommands` | 5 s | 是；响应丢失时已领取的条目在 `claim_expires_at` 后被重领，消耗一次尝试 | `StoreUnavailable` |
| `beginSpawn` | 5 s | 是（同令牌重复调用返回第一次的结果，不改 `spawn_intent_at`） | `{ok:false, reason}`；`StoreUnavailable` → 调用方不 spawn（安全关闭） |
| `assertCommandLive` | 5 s | 是 | `StoreUnavailable` → 视为不 live |
| `completeCommand` / `failCommand` | 5 s | 是：同令牌、同操作、同参数的重放返回第一次结果——**仅在该令牌之后没有新领取时**；之后一律 `stale_claim`，调用方用 `getCommand` 查证 | `stale_claim` 返回值，不抛 |
| `findCommandByIdemKey`、`getCommand` | 5 s | 是 | — |
| `noteDelivery` | 5 s | 否（每次调用代表一次投递）；失败时调用方不得处理该事件（L3 计数必须先于处理） | `LeaseLost`、`StoreUnavailable` |
| `countRecentEvents` | 5 s | 是（只读） | — |
| `withEmergencyTx` | 同 `withGoalTx` | 否（调用方在 `StoreUnavailable` 时整体重来） | `LeaseLost`、`EntryNotAllowed` |
| `takeOverForKill` | 5 s（含终止后端与一次重试） | 是（epoch 已变则返回当前状态） | `LeaseLost`（无权接管） |
| `recordHeartbeat` / `schedulerAlive` | 5 s | 是 | — |
| `revokeLease` | 5 s | 否（带 holder 与 epoch；重复调用因 epoch 已变而 `LeaseLost`） | `LeaseLost` |
| `putBlob` / `putArtifact` / `getArtifact` | 10 s | 是（内容寻址） | `putBlob`：`StoreUnavailable{unreferenced_full}`；`getArtifact`：`null`、`ArtifactCorrupt`、`StoreUnavailable`；`InvalidEvent` |
| `subscribe` | — | 断开后 1 s 重连 | 门铃丢失由 C4 轮询兜底 |
| `migrate`（命令行） | 每迁移 60 s；等锁 30 s | 否 | 退出 78 |
| 工厂 `create` / `start` / `dispose` | `create` 无 IO；`start` 10 s（连接、LISTEN、启动检查）；`dispose` 5 s | — | `start` 失败 → 退出 78；`dispose` 超时强制断开并记 warn |

## 5. 关键决定（五问）

### D-1 序号：每 Goal 行锁分配（ADR-0002）

1. **问题**：`bigserial` 在事务中分配、提交顺序可能不同，读者按序推进游标会永久漏掉晚提交的小序号（设计稿 §7.1）。
2. **方案**：(a) 全局 `bigserial` + 快照前缀读；(b) 全局串行锁；(c) **每 Goal 行锁**（选）：锁 Goal 行后 `goal_seq = last_seq + 1`，提交顺序等于序号顺序，不同 Goal 互不阻塞。
3. **数据流**：任何追加入口 → BEGIN → 锁 Goal 行 →（推进单元：短锁租约行做开头检查）→ 每个 draft：写入管线（D-5）→ 入口与终态检查（D-11）→ 幂等查重（D-2）→ 分配序号、算哈希 → INSERT → 更新 `last_seq, last_hash, updated_at` → `NOTIFY goal_events` → 终态一致性检查（D-11）→（推进单元：短锁租约行做提交前检查，D-4）→ COMMIT。
4. **失败**：中途抛错整体回滚，无空洞；长事务被超时截断。
5. **验证**：C2-CONC-01 用 `appendCommandEvents`（只经 Goal 行锁，不经租约行锁）；变异「去掉 Goal 行锁」必须失败。证明不了吞吐。

### D-2 幂等：锁内先查后插，比较稳定指纹

1. **问题**：至少一次投递下同一输入会处理多次；只比 payload 哈希不够。
2. **方案**：(a) `ON CONFLICT DO NOTHING` 会留空洞；(b) **锁内先查**（选），指纹 = `sha256(JCS({type, v, actor, task_id, causation_id, payload_sha256}))`，存 `events.fingerprint`。
3. **数据流**：查到 → 同指纹：返回已有事件 `duplicate: true`；不同：`IdempotencyConflict{idem_key}`。
4. **失败**：冲突说明上游不确定，C4 转为 `goal.stopped(internal_error)`。
5. **验证**：C2-IDEM-01。

### D-3 哈希链：调用 C1 的函数，交付 `verifyChain`

1. **问题**：写时算与读时复算必须一致。C1 v4 已交付 JCS、`payloadSha256`、`eventHash`、`genesisHash` 和固定向量（C1-CON-13、C1 design §3）；C2 只负责存储写入时调用它们，并交付 `verifyChain`（审计 r3 I3-6）。
2. **方案**：C2 不另定规则。字段级数值约束由各字段 schema 决定（`duration_ms` 整数、`cost_usd` 可为小数），写入管线按 schema 校验，不一刀切拒绝小数。依赖方向 `infra/store → shared-kernel ← audit`。时间戳在事务内取数据库时钟并截断到毫秒。
3. **两种链头**：同快照链头只能发现「事件被截断而 Goal 行未被同步改写」；外部保存的链头（ADR-0010、`verify-trace --expect-head`）能发现改写了 Goal 行的截尾。两者都发现不了「改写事件、重算后续全部哈希并改写所有链头副本」（能力上限，THREAT-MODEL）。
4. **首坏序号**：`first_bad_seq` = 第一个检查失败的实际存在的事件的 `goal_seq`；删除中间第 17 条报告 18（C1 v4 trace 已写明，C2 U7）。
5. **验证**：C2-CHAIN-01（存储写入向量事件得到向量哈希；独立复算）、02、03、04。JCS 自身的拒绝（BigInt、函数、`1e21` 等）属于 C1-CON-13a；C2-PORT-03a `non-json` 行只断言存储入口不吞掉这类错误。

### D-4 租约与 fencing：不加锁的开头检查、`FOR SHARE` 的提交前检查、自撤与 kill 接管（R38、D0 Q-C2-D-03）

1. **问题**：A 过期后若还在写就破坏单写者；同 holder 过期重获不换 epoch 会让旧回调通过 fencing；守卫的「吊销租约」要能让一个**正在进行**的失控推进写不进去；kill 不能被一个停住的宿主（暂停的进程、卡住的事务）挡住（审计 r4 ②Critical 1）。
2. **方案**：(a) 租约行锁持到提交：吊销与接管都要等旧事务；(b) **推进单元全程持 Goal 行锁；开头检查是不加锁的读；提交前检查对租约行 `FOR SHARE`，只持到提交**（选），两次都核对 holder、epoch、`expires_at > clock_timestamp()`。
   - `acquireLease` 先锁 Goal 行：别的 holder 等进行中的推进结束（单写者不变）。
   - **自撤** `revokeLease(goal_id, holder, epoch)`：只锁租约行，只在「提交前检查到提交」这一瞬间等待；成功后进行中的推进在提交前检查失败、整体回滚。
   - **kill 接管** `takeOverForKill(goal_id, kill_id, taker)`（按 R38a ①～④）：① **登记不锁 Goal 行**：kill 先在不锁 Goal 行的小事务里提交登记——单 Goal kill 的 K1（`kill_requests`），全局 kill 的 G1、G2（`kill_requests` 及其成员行 `kill_request_goals`）；之后需要 Goal 行锁的部分（追加 `operator.kill`、入队停止命令、置位）才去等锁。② **推进会话带标记**：每个推进事务开头 `SET LOCAL application_name = 'cimedic/adv/<goal_id>/<epoch>'`，事务结束即失效；不缓存 `backend_pid`，**不另加 advisory lock**。③ **只终止确认的阻塞者**：kill 等 Goal 行锁超过 `TAKEOVER_WAIT_MS = 500` 后，由另一条连接执行**一条单语句的条件终止**：`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid = ANY(pg_blocking_pids(<等待中的 kill 后端>)) AND usename = 'cimedic_app' AND application_name LIKE 'cimedic/adv/<本 goal_id>/%' AND xact_start < clock_timestamp() - interval '1 second'`（`TAKEOVER_MIN_TX_AGE_MS = 1000`，与 C4 X4b3-1 的「≤ 1 s」一致）。筛选与终止在同一条语句里完成；后端即使在此之前换了事务，新事务已没有这个标记（`SET LOCAL` 随事务失效），不会被误杀；只有它恰好又是本 Goal 的推进时才会被终止，而那本来就该被 kill 抢占。非推进会话（例如 `resumeKill` 的成员处理、owner 会话）没有标记，永不被终止，kill 继续等待至 `TAKEOVER_LOCK_TIMEOUT_MS = 3000`。④ `takeOverForKill` 的前提是「该 `kill_id` 已为这个 Goal 登记」（单 Goal 的目标，或全局的成员行）；拿到 Goal 行后在同一事务里 epoch + 1、租约给 taker。旧事务若在终止前已提交，写入保留、kill 在其后生效；被终止则整体回滚；旧持有者之后的调用都得 `LeaseLost`。停止通道不依赖 Goal 行锁：领取只锁命令行；不带事件的 `completeCommand` 只锁命令行；只有补写 R22/R40 事件或 `outbox.dead` 时才锁 Goal 行，而那发生在发信号之后（X4b3-1）。时限：通常 < 1 s；持锁推进停住时 ≤ 500 ms 等待 + 至多 1 s 事务年龄 + 终止，< 2 s（C4 的预算）。普通推进不能接管。
3. **epoch**：有效期内同 holder 续取不变；过期后（含自己）+1；renew、release、revoke 都比较 holder 与 epoch；接管也 +1。
4. **失败**：开头检查失败 → `LeaseLost`，`fn` 不执行；提交前检查失败 → 回滚 `fn` 的全部写入；接管 3 s 内仍拿不到 Goal 行锁 → kill 路径抛 `StoreUnavailable{partial, kill_id}`，由 C4 的 kill 槽续做。代价：推进中途租约过期会被回滚。**待验证**：`pg_terminate_backend` 对同角色后端的权限在 Postgres 16 上无需额外授权（官方文档写明「同一角色的后端可被终止，超级用户后端除外」），开发时实测。
5. **验证**：C2-LEASE-01..04；C2-LEASE-03a 的 `revoked`（不等待）、`kill-takeover`（首次 kill、两个宿主、< 2 s）、`final-fence`、`pid-reused`、`reuse-after-check`（R38a 验收变体一）、`late-blocker`、`unmarked-blocker`（R38a 验收变体二）、`takeover-forbidden`。

### D-5 写入管线与所有持久化文本

1. **问题**：Goal 行、Task 行、命令、`last_error`、审计元数据、artifact 都会落库。
2. **方案**：所有落库值只能来自 C1-CON-09 管线的最终值；goals/tasks 投影只从对应事件的最终 payload 复制；命令 payload 按 `commands/<kind>.v1`；`last_error` 经 `redactThenTruncate(2 KiB)` 与路径改写；审计元数据全是结构字段（`role` 枚举；`action` 只按模式 `^[a-z_]{1,48}$` 校验，取值表归 C7、数据库不加 CHECK，D0 Q-C2-D-06；`target` 为 goal_id 或 `*`；`request_id`、`kill_id` 模式）；artifact 内容必须是合法 UTF-8 文本（v1 的 artifact 种类 `ci_log diff argv context trace` 都是文本），先脱敏再按**脱敏后**字节数检查 10 MiB 上限，非 UTF-8 拒绝（`artifact_not_utf8`，审计 Codex v2 I-8）。所有入口共用 `src/infra/store/common/prepare.ts`。
3. **数据流**：入口 → prepare（校验原始 → 脱敏自由文本 → 结构字段含密钥即拒绝 → 按 schema 校验字段级数值 → 复验最终值 → JCS → `payload_sha256`、指纹）→ 落库。
4. **错误**：只携带**安全关联字段**——`goal_id`、`task_id`、`outbox_id`、`kill_id`、`idem_key`、字段路径与错误码。这些都是结构字段，已经过「结构字段不含密钥」检查；不携带任何自由文本或输入值（审计 Codex v2 I-8）。
5. **验证**：C2-PORT-03（同一合成密钥经七个入口，全库扫描 0 命中；字段级数值表）、C2-PORT-02。

### D-6 工厂与内存 fake

1. **问题**：设计稿 §4.1、`03` §5.6 要求所有适配器经工厂创建；C3/C4 的 application 测试需要不依赖数据库的 fake；生产环境误用 fake 会让数据只在内存里。
2. **方案**：`EventStoreFactory`（显式注册表 `postgres`、`fake`）。fake 是内存实现，语义按 portable 子集（序号、幂等、游标、定时器、命令令牌、终态、入口矩阵、kill 登记）；行锁交错、权限、迁移等只有 Postgres 有意义的用例不进 portable。生产 profile（`NODE_ENV ≠ test`）请求 fake → `factory_fake_in_production`。c2b 交付前 `sqlite` 是未知 kind（C1 配置层已提前拒绝 `CIMEDIC_STORE=sqlite`，工厂层是第二道防线）。
3. **数据流**：装配入口 → `EventStoreFactory.create(kind, config, options?)`（纯计算、校验配置；`options = {hooks?, migrationsDir?}` 只在 `NODE_ENV=test` 时接受，生产装配传入即 `factory_invalid_config`，D0 Q-C2-D-08）→ `store.start()`（建连接池、LISTEN 连接、执行 D-9 的启动检查）→ 使用 → `dispose()`。
4. **失败**：`start()` 失败 → 宿主退出 78，`/readyz` false。`dispose()` 超时强制断开。
5. **验证**：C2-FACT-01（C1 的工厂契约模板参数化）；C2-PORT-01 的 `[fake]` 一侧。

### D-7 准入、证据先写后引用、提交即停止（R27、R-C7-04、R5 ①）

1. **问题**：(a) 并发提交会同时拿到最后一个名额；(b) Goal 一旦可见，任何宿主都必须能读到它的证据（v3 的「提交后发布」会在发布前宕机时留下缺证据的 Goal，审计 r3 I3-2）；(c) 提交时沙箱不可用，`goal.received` 与 `goal.stopped(sandbox_unavailable)` 必须同事务。
2. **方案**：
   - **先写 blob**（R43）：C7 先调 `putBlob(bytes)`：在 `blob:<sha>` advisory lock 下脱敏、算 sha256、写临时文件、fsync、rename 到正式位置（同内容已存在则复用），并插入或续上 `blob_leases(sha256, leased_until = now + 10 min)`；不插 artifact 行。没有 artifact 行引用的 blob 是「未引用 blob」，总量上限 64 MiB（超出 → `StoreUnavailable{unreferenced_full}`）。回收在同一把锁下，只删「没有 artifact 行、且租约已过期」的 blob。
   - **再建 Goal**：`createGoal({draft, artifacts: [{kind, sha256}], audit?, stopped_draft?}, {max_active})` 一个事务：`admission:<tenant>` advisory lock → 幂等查重（重放不占名额）→ 数进行中的 Goal（满 → `TooManyActiveGoals`）→ 对每个 sha 取事务级 `blob:<sha>` 锁，核对 blob 存在且哈希正确（否则 `InvalidEvent{artifact_missing}`，C7 重新 `putBlob` 一次再提交）、draft 的 `evidence` 指针与之相等（否则 `evidence_mismatch`）→ 插 Goal 行、seq 1 `goal.received`、`artifacts` 与 `artifact_refs` 行、可选的 seq 2 `goal.stopped` 与审计行。
   - **`stopped_draft`**（R-C7-04）：内容固定为 `goal.stopped{reason: sandbox_unavailable, summary: "container sandbox required for untrusted target", side_effects: []}`，actor `host`，`causation_id` = `goal.received` 的 id；投影为 `stopped`、`needs_turn = false`；幂等重放不再追加。
3. **失败**：`createGoal` 失败或被拒，blob 保持未引用，租约到期后回收。正确性来自 per-sha 锁加存在性核对，租约只用来避免过早回收：回收先于提交 → 文件不在 → `artifact_missing`；提交先于回收 → 已有行引用，不会被删。取代 v4 的「按修改时间、1 h」。
4. **验证**：C2-ADM-01、C2-ADM-02（含另一个存储实例在门铃后立即读证据）、C2-ART-03a `gc-vs-create`。

### D-8 artifact 的引用、完整性与目录信任边界

1. **问题**：多副本共享、半提交、跨 Goal 同内容、调用方传入的哈希、数据目录里被放置的符号链接。
2. **方案**：内容只存一份（`artifacts.sha256`）；每个引用它的 Goal 一行 `artifact_refs`；`getArtifact(goal_id, sha256)` 只在有引用时返回字节（设计稿 §8 隔离）；无引用或 blob 缺失返回 `null`，哈希不符或不是普通文件抛 `ArtifactCorrupt`，存储故障抛 `StoreUnavailable`（C5 U-14）；`sha256` 必须匹配 `^[0-9a-f]{64}$`；blob 路径只由校验过的哈希拼出；**读写 blob 时不跟随符号链接**（`lstat` 检查后以 `O_NOFOLLOW` 打开；遇到符号链接或非普通文件 → `ArtifactCorrupt`）；`blobs/` 目录在 `start()` 时检查属主为当前用户、权限不宽于 0700，否则启动失败 78（审计 Codex v2 I-8）。
3. **数据流**：`putBlob(bytes)` 只写 blob（D-7）；`putArtifact(goal_id, kind, bytes)`（Goal 已存在时，例如执行器的 diff）→ 管线 → 写 `.tmp-<host_id>-<pid>-<随机>` → fsync → rename 为 `<aa>/<sha256>`（已存在且哈希正确则删临时文件）→ fsync 目录 → 一个事务插 `artifacts`（`ON CONFLICT DO NOTHING`）与 `artifact_refs`。行已存在但文件缺失或损坏 → 重写（修复）。
4. **失败**：rename 前崩溃 → 只留临时文件；rename 后插行失败 → 重试 put 补行。临时文件只清理「本宿主且 pid 已死」或「超过 24 h」的。
5. **验证**：C2-ART-01..03。

### D-9 迁移、宿主启动检查、三个连接

1. **问题**：运行、迁移、测试三种连接权限不同；宿主不能在不安全或未迁移的库上工作。
2. **方案**：角色名 `cimedic_owner`（迁移）与 `cimedic_app`（运行），库名 `cimedic`；C8 的初始化脚本只建角色和库，**全部表级授权由 `0001_init.sql` 负责**（C8 U4-25）。`DATABASE_URL`（运行，`cimedic_app`）、`MIGRATION_DATABASE_URL`（迁移，`cimedic_owner`；未设置时迁移拒绝运行）、`GATE_DATABASE_URL`（gate 与测试）。**宿主从不迁移**（C2-A20，偏离设计稿 §6 前半句，写进 REPORT）；`start()` 在领取任何租约或命令之前检查迁移到最新、校验和一致、运行角色不能 UPDATE/DELETE/TRUNCATE `events`、`operator_audit`，任一失败退出 78。迁移：同一连接 `pg_advisory_lock`（等 30 s）→ 每个文件自己一个事务并同事务登记。**开闭**：已登记的迁移文件内容变化即拒绝（运行时校验和）；合并层面由 C1 `closed-surface` 拦截对已存在迁移文件的修改。
3. **逐表授权**：`events`、`operator_audit` 只有 `SELECT, INSERT`；`schema_migrations` 只有 `SELECT`；其余表 `SELECT, INSERT, UPDATE`；任何表都没有 `DELETE`、`TRUNCATE`、DDL（定时器取消用 `cancelled_at`）。
4. **失败**：迁移失败该版本回滚、未登记；锁超时退出 78。
5. **验证**：C2-MIG-01/02、C2-PRIV-01。

### D-10 命令：有效领取、R2/R23 键、R22 写入规则、尝试上限、名额、`beginSpawn`

1. **问题**：迟到的执行者不能写结果；不同种类的命令不能互相冒写；spawn 意图要持久化，崩溃后不得悄悄起第二个 Worker；名额不能在遗留进程还活着时释放，也不能因为某条路径无人可写 `worker.exited` 而永久占住（审计 r3 Critical：dead 路径永久占名额、第 5 次领取仍能 `beginSpawn`）。
2. **方案**：
   - **有效领取** = `state='running' AND claim_token = 参数 AND claim_expires_at > clock_timestamp()`。`lease_ms` 由调用方按 C4-A9 给出（`start_worker` 720 s、`run_review` 390 s、`stop_worker` 45 s）。
   - **领取**：`pending`（到期）或过期 `running`，**都要求 `attempts < 4`**；`stop_worker` 优先；领取结果带 `spawn_intent_at`、`spawn_host`、`goal_kill_requested`。
   - **耗尽回收**（C4-DSP-08 行 3、R22）：领取事务发现「过期 running 且 `attempts ≥ 4`」或 `failCommand(retry)` 时 `attempts ≥ 4` 的命令，**永不再交给任何领取者**（所以不存在能对它 `beginSpawn` 的令牌）；领取事务提交后，逐个在它的 Goal 事务里（Goal 行 → 命令行，锁下复验）置 `dead{claims_exhausted}`、追加恰好一条 `outbox.dead`；若是 `start_worker` 且有 `worker.started` 或 `spawn_intent_at` 而无 `worker.exited`，同事务入队或重新激活 `stop_worker:<task_id>{reason:"stop", grace_ms:5000}`；若是 `run_review` 且有 `spawn_intent_at` 或 `review.started` 而无审查结果，同事务入队或重新激活 `stop_worker:<审查 task_id>{reason:"stop", grace_ms:5000}`（R40，取代 v4 的「交给每 Goal 作用域清理」：第四次清理也失败时没有任何执行者）。
   - **无痕迹的 `start_worker`**（R39，R3 的第二个例外）：`start_worker` 变为 `dead`（经 `failCommand({dead})` 或耗尽，**不论 `error_code`**，包括 `sandbox_unavailable`，R39a）且既没有 `spawn_intent_at` 也没有 `worker.started` 时，存储在置 dead 的同一事务里先追加 `outbox.dead{error_code}`，再追加 `worker.exited{reason: crashed, exit_code: null}`（键 `<outbox_id>:worker.exited`），并释放名额；旧令牌此后都不 live，`beginSpawn` 不可能成功，因此可证 0 次 spawn。C3 在同一 step 里先见 `outbox.dead{sandbox_unavailable}` 则停为 `sandbox_unavailable`，否则按 `crashed` 进入 `recover`。`dead{sandbox_unavailable}` 同样补写（R39a 裁决「一律补写」，C1-CON-07 v6.3 一致）：C3 在同一 step 里先见 `outbox.dead{sandbox_unavailable}` 即停为 `sandbox_unavailable`，之后的 `worker.exited` 只作记录（C3-SM-03e），停止原因不变。
   - **意图之后不能 dead**（C4-DSP-08）：`start_worker`/`run_review` 一旦 `spawn_intent_at` 非空，执行器的 `failCommand({dead})` 被拒（`InvalidEvent{dead_after_spawn_intent}`）。执行器要么在 `cleanup` 确认进程消失后 `completeCommand([worker.exited{crashed}])`（或 `review.rejected`），要么 `failCommand({retry_in_ms})` 交给重领者的 `recover`；尝试耗尽后走上一条的回收。这样每条带启动痕迹的命令都只有两种结局：执行器自己确认并写 `worker.exited`，或回收入队的停止命令确认并写（R22）。
   - **`beginSpawn(outbox_id, token)`**（R1、R28、C2 U4）：只对 `start_worker`、`run_review`；一个事务锁 Goal 行 → 命令行 → 核对有效领取、Goal 非终态、`kill_requested = false`、该 Task 没有任一停止键的命令（任何状态）、（`start_worker`）`spent.worker_runs < budget.max_worker_runs` → 写 `spawn_intent_at = now`、`spawn_host` → 提交。spawn 在锁外。`stop_worker` → `wrong_kind`；同令牌已写过意图 → `{ok: true, already: true}`。`spent.worker_runs` 取 Goal 投影（C4 每次推进后按 C3 的计费写回，`worker.started` 时 +1）；同一 Goal 同一时刻至多一个运行中的 Task（设计稿 §4.4 不变量 2），所以投影不会落后于并发的另一次 spawn。
   - **执行器事件写入**：`appendCommandEvents` 与 `completeCommand` 按命令种类限定事件类型；payload 里有 `outbox_id` 的类型（`worker.started`、`worker.progress`、`worker.exited`、`task.evidence`、`review.*`）要求它等于该命令；`worker.output` 没有该字段，只靠领取的命令和 Task 绑定（审计 r3 Critical：v3 要求所有事件带 `outbox_id`，与 C1 的 `worker.output` schema 冲突）。
   - **R22 例外**：`stop_worker:<task_id>` 的领取，在该 Task 的 `start_worker` 已 `dead{claims_exhausted}`、且（有 `worker.started` 或 `spawn_intent_at`）、且尚无 `worker.exited` 时，可经 **`completeCommand`**（不是 `appendCommandEvents`）写一条 `worker.exited{reason: crashed, outbox_id: <start_worker 的 id>}`，幂等键 `<start_worker outbox_id>:worker.exited`。存储核对全部条件。确认不了时停止执行器以 `dead{worker_unconfirmed}` 结束，名额继续占用，按 RUNBOOK 处理。
   - **R40 例外**：`stop_worker:<审查 task_id>` 的领取，在该审查 Task 的 `run_review` 已 `dead{claims_exhausted}`、且（有 `spawn_intent_at` 或 `review.started`）、且尚无审查结果时，可经 `completeCommand` 写一条 `review.rejected{outcome: checks_failed}`（七项齐全，`fresh_clone_tests.detail = "interrupted; not rerun"`，`outbox_id` 填 `run_review` 的 id）。确认不了 → `dead{worker_unconfirmed}`、不写事件、该 Goal 的审查作用域保持占用。
   - **L0 批次**（R41）：`start_worker` 的领取可在一次 `completeCommand` 里按顺序写至多一条 `guard.escalated{level: terminate, detector: resource_*, task_id: 本 Task}`，紧接着 `worker.exited{reason: crashed}`；级别、检测器、Task、条数、顺序任一不符 → `InvalidEvent`，整批回滚。L0 不追加 `level: stop`。
   - **`worker.progress`**（R46）：幂等键 `worker.progress:<outbox_id>:<sample_seq>`（`sample_seq` 取 payload），存储核对键与 payload 一致、`outbox_id` 等于领取的命令；同一次观测的重试为重复，A→B→A 为新条目。
   - **R2、R23 键**：`start_worker:<task_id>`、`run_review:<task_id>`、`stop_worker:<task_id>`、`stop_worker:<task_id>:kill`。停止键：`pending`/`running` 时同键入队为重复、保留第一条；`done`/`dead` 时同键入队**重新激活**（`pending`、`attempts = 0`、payload 不变、`rearm_count + 1`）。另外两键同键不同指纹 → `IdempotencyConflict`。
   - **名额**（INV-C2-8）：`start_worker` 首次领取置 `slot_held`；释放条件：该 Task 的 `worker.exited` 被追加（同事务）；或命令 `done`/`dead` 且无 `spawn_intent_at`、无 `worker.started`。计数与领取在 `bulkhead:start_worker` advisory xact lock 下进行。
   - **失败**：`failCommand(id, token, {retry_in_ms, error} | {dead: {error_code, error}})`，`error_code ∈ executor_failed sandbox_unavailable claims_exhausted worker_unconfirmed`；dead 同事务追加 `outbox.dead{error_code}`。
   - **重放**：存 `last_claim_token`、`last_outcome`、`last_params_sha256`；同令牌、同操作、同参数、且之后无新领取 → 返回首次结果 `replayed: true`；否则 `stale_claim`。
   - 入队或重新激活命令的事务提交前 `NOTIFY commands_ready`。
3. **数据流**：Dispatcher → `claimCommands` →（执行器）`assertCommandLive` → `beginSpawn` → OS spawn → `appendCommandEvents([worker.started, worker.output…, worker.progress…])` → `completeCommand([worker.exited, task.evidence])`，或 `failCommand`。
4. **失败**：`beginSpawn` 与 OS spawn 之间、OS spawn 与 `worker.started` 之间崩溃 → 意图已在库里；重领者的 `recover` 看到意图永不再 spawn，按确定性名称发现并清理（C4-DSP-05）；清理确认不了就 retry，直到耗尽后由回收入队的停止命令兜底。
5. **验证**：C2-CMD-01..10、C2-PORT-05。

### D-11 写入入口矩阵、命令种类绑定与终态一致性

1. **问题**：只做 schema 校验时，任何入口都能写形状合法的任意事件；终态事件与投影只单向核对时会出现「事件说停了、投影还在 working」。
2. **入口矩阵**（表驱动，新增类型只加表项）。v2 的 `appendInputEvents` 在 v1 没有合法调用方，已从端口删除（C2 U8）：

   | 入口 | 允许的事件类型 |
   |---|---|
   | `createGoal` | `goal.received`（seq 1）；可选 `goal.stopped`（seq 2，内容见 D-7） |
   | `requestKill` / `resumeKill` | `operator.kill`；`outbox.enqueued`（仅 `stop_worker`） |
   | `appendCommandEvents`，`start_worker` 的领取 | `worker.started`、`worker.output`、`worker.progress` |
   | `completeCommand`，`start_worker` 的领取 | `worker.output`、`worker.progress`、`worker.exited`、`task.evidence`；以及 L0 批次的那一条 `guard.escalated`（R41） |
   | `appendCommandEvents` / `completeCommand`，`run_review` 的领取 | `review.started`、`review.passed`、`review.rejected` |
   | `completeCommand`，`stop_worker` 的领取 | 只有 R22 例外的那条 `worker.exited`，或 R40 例外的那条 `review.rejected` |
   | `failCommand` / 耗尽回收 | `outbox.dead`；`outbox.enqueued`（仅 `stop_worker`）；无痕迹 `start_worker` 的那条 `worker.exited{crashed}`（R39，由存储写） |
   | `withEmergencyTx`（持租约，R42） | `guard.escalated{level: stop}`、`goal.stopped{internal_error}`、`outbox.enqueued`（仅 `stop_worker`）；另可写死信行、`emergency` 投影、越过有毒事件推进游标（不可取消定时器） |
   | `withGoalTx`（持租约） | `agent.*`、`policy.*`、`task.created`、`outbox.enqueued`、`timer.fired`、`budget.exhausted`、`guard.escalated`、`goal.finished`、`goal.stopped` |

3. **终态**：Goal 已有 `goal.finished` 或 `goal.stopped` 之后，只接受 C1-CON-05 的审计类事件（`worker.output worker.progress worker.exited task.evidence review.started review.passed review.rejected outbox.dead operator.kill guard.escalated` 和 `stop_worker` 的 `outbox.enqueued`），其余 → `GoalTerminal`。**提交时双向核对**：本事务追加了终态事件 ⇔ 本事务把投影改为对应终态；原因与结果一致；至多一个终态事件；否则 `ProjectionMismatch`。`needs_turn`、`spent`、`size`、非终态 `state` 是派生字段，只经 `withGoalTx` 写。
4. **kill 优先，迟到的决定丢弃**（R50、R36；C2 U3 作废）：C4 的决定事务锁住 Goal 行后先看 `kill_requested`；为真时先处理 kill（必要时先调 `resumeKill` 的成员处理），再 step `operator.kill` 使 Goal 进入 `stopped(kill_switch)`；迟到的决定不追加、不结算（预留已在 `agent.turn.started` 时计入）。存储侧规则不变：终态后的 `agent.decision` 被拒。行为验收在 C4-TURN-03a。
5. **验证**：C2-PORT-04、C2-PORT-05、C2-TERM-01。

### D-12 kill：`kill_id`、单 Goal 与全局、生效点与续做（R4、R7、R28、ADR-0009）

1. **问题**：kill 是唯一权威入口（R4）；续做需要稳定的 `kill_id`（R7）；「kill 已生效」只能有一个信号（R28），并且与 `beginSpawn`、入队有严格先后；已终态但仍有 Worker 在跑的 Goal 也必须被停掉（R-C7-01，审计 r3 Critical）。
2. **单 Goal**（两步，每步都可续做）：**K1** 在不锁 Goal 行的小事务里提交 `kill_requests{kill_id, scope: goal, target, actor, state: registered}`（同 `kill_id` 不同目标或角色 → `IdempotencyConflict`，C7 映射 409）；**K2** 锁 Goal 行（等待超过 500 ms 即按 D-4 接管，K1 已授权）：置 `kill_requested`（终态 Goal 只改这个标志）；追加 `operator.kill{scope: goal, request_id, kill_id}`（idem_key `kill:<kill_id>`，causation = `goal.received`）；为每个「已入队 `start_worker`、无 `worker.exited`」的 Worker Task 入队 `stop_worker:<task_id>:kill{kill, 2000}` 并追加 `outbox.enqueued`；写一行审计；置请求 `completed`；`NOTIFY commands_ready`。同参数重放只在 `completed` 时是无操作，否则执行 K2（审计 r4b2 ①N-1、②：K1 后崩溃不能留下永不入队的停止命令）。
3. **全局**（四步，每步都可续做）：
   - **G1**：不取任何锁，提交 `kill_requests{kill_id, scope: global, actor, state: registered}`。
   - **G2**（R37 的成员确定）：先按 `tenant_id` 升序取各租户的 `admission:<tenant>` advisory lock（`createGoal` 取的就是这把，创建与成员确定严格先后），不锁任何 Goal 行；选成员集 = 非终态 Goal ∪ 「有已入队 `start_worker`、无 `worker.exited` 的 Worker Task」的终态 Goal；插 `kill_request_goals`；写唯一一行审计；`state: members_fixed`；提交。在 G2 之前提交的 Goal 是成员；在准入锁上等待、G2 之后才提交的不是。
   - **G3**（生效）：按 `goal_id` 升序 `FOR UPDATE` 锁成员 Goal 行（某行等待超过 500 ms 即按 D-4 接管，已提交的成员资格授权）；对**全部**成员置 `kill_requested = true`；`state: effective`；提交。**生效点 = G3 提交**。
   - **G4**：逐个成员各开一个 Goal 事务，执行 K2 的事件与入队部分（不写审计），置 `processed_at`；全部完成置 `completed`。
   - **为什么把 R37 的单一登记事务拆成 G2、G3**：R37 要求「取准入锁 → 选成员 → 锁成员行并置位」在一个事务里，但成员行可能被一个停住的推进锁住，而 R38 的接管需要**已提交**的授权——成员资格尚未提交时无法合法接管（审计 r4b2 ②）。拆开后：成员确定仍在准入锁下完成（R37 的 create-first / register-first 语义不变），接管有已提交的依据；G2 与 G3 之间对成员的 `beginSpawn` 或入队可能成功，与 R28 下「登记前已通过核对」的情形相同，由 G4 入队的 `:kill` 停止命令兜底。偏离 R37 的字面，写进 register-updates-r4b-c2 W14，**待整合者确认**。
   - **续做**：`listIncompleteKills()` 返回所有未 `completed` 的请求及其 `state`；`resumeKill(kill_id)` 从记录的 `state` 继续（`registered` → G2，`members_fixed` → G3，`effective` → G4；单 Goal 的 `registered` → K2），幂等、并发安全；未登记的 `kill_id` → `GoalNotFound`。C4 的 kill 槽对登记超过 1 s 仍未完成的请求调用（R28），并用 `listKillPending()` 找出待 kill 的 Goal（含只完成 K1 的单 Goal kill 的终态目标）。
   - **终态竞争**：`kill_requested` 不阻止 Scheduler 写 `goal.finished`/`goal.stopped`；处理时已终态且无未结束 Worker 的成员只记录 `operator.kill`。
4. **失败**：任何一步之后崩溃都由续做从记录的 `state` 继续；处理中途失败 → `StoreUnavailable{partial, kill_id}`；G3 之后未处理的成员也不能再启动副作用。
5. **验证**：C2-KILL-01、02；C2-CMD-09b。M5 端到端计时归 C7/C8。

### D-13 L3 系统环的存储支持（R8、R30、R42，设计稿 §11.1）

1. **问题**：L3 要数「同一事件被投递了几次」「每个 Goal 每分钟的事件数（不含 `worker.output`）」；超限时死信、`guard.escalated{stop}`、`goal.stopped(internal_error)` 与 `emergency` 投影不能只成功一半（审计 r4 C4 ① C-02）；投递计数必须在处理事务回滚、宿主崩溃后仍在。
2. **方案**：
   - `noteDelivery(goal_id, lease, consumer, goal_seq) → {count, consumed}`：处理该事件之前在独立的短事务里调用（短锁租约行做 fence，再锁计数行，不锁 Goal 行），`event_deliveries.count + 1`；游标已越过该 seq 时不再增长；
   - `countRecentEvents(goal_id, window_s, {exclude_types}) → {count}`：按 `events.ts`（数据库时钟），`(goal_id, ts)` 索引；
   - **`withEmergencyTx(goal_id, lease, fn)`**（R42）：持租约（fence 同推进单元），但不要求处理有毒事件；只允许写：`dead_letters` 行（原独立的 `deadLetter` 并入这里，只追加、幂等）、`guard.escalated{level: stop, detector: delivery_count | event_rate | causation_depth}`、其后的 `goal.stopped{internal_error}`（内容由 C4 的 `emergencyStop(facts, …)` 产出，R29）、未结束 Worker 的停止命令、`stopped/internal_error` 投影加 `projection_source = emergency`、把游标推过有毒事件的序号；一次提交，任何一步失败全部回滚。授权例外只有两点：可以不处理有毒事件就推进游标；可以在投递计数超限时写入。事件顺序先 `guard.escalated` 后 `goal.stopped`（C3 V-3）。检测器名用 C1 `guard_detector` 的取值（R42 正文写的 `delivery_max`/`events_per_minute` 对应 `delivery_count`/`event_rate`）；
   - 应急事务**不**取消定时器（C4 X4b2-4）：终态 Goal 不会被 `listGoalsToAdvance` 选中，终态后 `timer.fired` 被拒（C2-TERM-01），所以残留定时器只是空操作；
   - `listKillPending()`：不论租约归谁，返回「`kill_requested` 且尚无 `goal.stopped`」的 Goal，以及未完成 kill 的单 Goal 目标与全局成员（不论是否已终态），供 C4 的 kill 槽使用（X4b2-2、审计 r4b2 ①N-1）；`assertCommandLive({lock: true})` 在 Goal 行 `FOR SHARE` 下复查（X4b2-3、R47）；
   - `revokeLease`（D-4）；`recordHeartbeat(host_id)` 与 `schedulerAlive(window_s)`（C4 U4-7：`/readyz` 的 `scheduler` 检查读「window 内有宿主续过租约或写过心跳」）。
   阈值（第 `guard_delivery_max + 1` 次投递不再处理）由 C4 决定。
3. **数据流**：C4 Scheduler → `noteDelivery` →（超限则 `withEmergencyTx`）→ 否则 `withGoalTx` 处理事件；升级阶梯 → `revokeLease`。
4. **失败**：`noteDelivery` 失败 → 调用方不处理该事件；`withEmergencyTx` 失败 → 全部回滚，C4 重试。
5. **验证**：C2-GUARD-01a（含 `emergency-atomic`、`emergency-rollback`、`emergency-forbidden`）；C2-LEASE-04a `heartbeat`。

## 6. 依赖清单

`pg` 8.23.1（MIT）；Postgres `16.16-alpine@sha256:f2f98726…`；测试用 vitest、`node:crypto`（独立 JCS 复算）。都已在 AGENT.md 依赖表（C1）或本 change 新增登记。
