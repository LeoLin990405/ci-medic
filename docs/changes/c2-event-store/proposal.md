PRD: docs/prd/ci-medic.md
change-type: feature

# C2 event-store — 提案（v3）

**风险等级：高**（`03` §8.1 第 4 条数据库迁移与事件格式；第 2 条最小权限与隔离；第 3 条 kill 与审计链；第 5 条对外可见的数据库状态与存储端口；第 7 条新增外部依赖 `pg`、Postgres 镜像）。规格须经 Leo 批准才能开工。

v3 按 Leo H-05 收敛：**只交付 Postgres（A 级）和内存 fake**；SQLite 移到后续 change `c2b-sqlite`（只有存根）。v4 是 H-05 的最后一轮修订；r4b（H-12）只修 Critical：R37～R43、R46、R50 与 C-3 的组合场景。v4 修订时：落实登记表 R22、R23、R27、R28、R30 等第 4 轮待办，处理两份第 3 轮审计；按 H-08、H-10 送 Codex 双审，开发者为 Grok（H-09）。

## 为什么做

Postgres 是唯一的事实来源，宿主无状态（`03` §1 原则 1）。崩溃恢复（PRD M8）、kill 3 s 生效（M5）、轨迹可校验（M4）、防失控的系统环（M10 / 设计稿 §11.1 L3）都依赖存储层的不变量：

1. 每个 Goal 的 `goal_seq` 连续无空洞，读者按序读不会漏（设计稿 §7.1）；
2. 一次推进的全部写入在一个事务里（§7.2）；
3. 同一 Goal 同一时刻只有持有有效租约的宿主能推进（§7.3）；
4. 事件只追加、按 Goal 做哈希链；进入终态后只能追加审计类事件（§4.4 不变量 4，C1-CON-05）；
5. 命令的每次领取都有独立、有时限的令牌；结果只能由该命令种类的执行器、以当前令牌写入（R3）；
6. kill 一旦被接受，不能再入队或启动除停止以外的副作用（§4.4 不变量 6）；
7. 全局 Worker 并发不超过隔舱上限，名额在进程确认消失前不释放（§11）；
8. 同一事件被投递的次数、每个 Goal 的事件速率可以被可靠地数出来（§11.1 L3）。

## 做什么

- 端口（伪代码见 `specs/store-port.md`）：
  - `src/orchestration/ports/event-store.ts`：Goal 创建（含准入、引用已写好的 artifact blob、提交即停止）、推进单元、带令牌的执行器事件追加、事件读取与快照、游标、租约、定时器、命令（领取、`beginSpawn`、完成、失败、按键查找）、kill（单 Goal、全局登记与续做）、投影、L3 支持（投递计数、近期事件数、死信、吊销租约）。
  - `src/audit/ports/event-reader.ts`：只读子集。
  - `src/shared-kernel/ports/artifact-store.ts`：按 Goal 引用的内容寻址 artifact。
- `EventStoreFactory`（`src/infra/store/factory.ts`，设计稿 §4.1、`03` §5.6）：kind `postgres`、`fake`；`sqlite` 由 c2b 注册。
- `src/shared-kernel/hash-chain.ts` 中的 `verifyChain`（JCS 与哈希函数由 C1 交付，C2 只在存储写入时调用它们，C1 design §3）。
- Postgres 适配器 `src/infra/store/postgres/`：`pg`、迁移 `migrations/0001_init.sql`、advisory lock、逐表最小权限、`NOTIFY goal_events`、`NOTIFY commands_ready`。
- 内存 fake `src/infra/store/fake/`（工厂可注册，生产 profile 拒绝），通过契约测试的 `@portable` 子集。
- 契约测试 `tests/contract/event-store/`（`[postgres]` 全量、`[fake]` portable 子集）、并发测试 `tests/contract/concurrency/`、工厂契约测试 `tests/contract/factories/event-store*`。
- `gate/required-suites.json` 加 `"contract"`。

## 明确不做

- SQLite（`c2b-sqlite`）。
- 推进循环、续做调度、执行器、kill 的 HTTP 入口、L3 的阈值判断（C4、C6、C7）：C2 只提供原子操作和计数。
- 保留期清理（C1 design D-7、PRD §6）：v1 payload 永不为空。
- 多租户真实隔离（只有 `default`，但所有查询带 `tenant_id`）；生产规模性能。
- 多机共享 blob：只支持单宿主，或 compose 下所有宿主挂载同一 `CIMEDIC_DATA_DIR` 卷。
- 防御「改写事件、重算整条链并改写所有链头副本」的攻击者（PRD M4、ADR-0010、THREAT-MODEL 已知限制）。

## 依赖

C1 v3（contracts、写入管线、Redactor、SecretProvider、配置、工厂辅助、gate、`GATE_DATABASE_URL`、`MIGRATION_DATABASE_URL`）。外部：`pg` 8.23.1（MIT）；`postgres:16.16-alpine@sha256:f2f98726…`（下载需 Leo 批准，`phase0/infra.md` §6）。

## 备选方案（整体）

- **持久化执行引擎（Temporal、DBOS、Restate）**：省掉租约、定时器、outbox 的自研，但多一个服务或运行时约束，评委上手变难，且每 Goal 哈希链仍要自己做。ADR-0003 写明重新考虑的条件。
- **保留 SQLite 在 C2 内**：见 c2b 存根「为什么拆」。
- **全局自增序号 + 快照前缀读**：见 design D-1（ADR-0002）。

## 影响哪些契约

- 实现 C1-CON-03、05、07、09、13 在存储侧的全部要求。
- 对外可见的数据库状态（`migrations/0001_init.sql`）相对设计稿 §6 的增量（写进 REPORT「与设计稿不一致」）：
  1. `events` 增加 `payload_sha256`、`fingerprint`（内部列，不在信封、不参与哈希）；
  2. `goals` 增加 `request_hash`、`target jsonb`、`acceptance jsonb`（替代 `constraints`）、`limits_snapshot jsonb`、`flags_snapshot jsonb`、`needs_turn boolean`、`projection_source text NOT NULL DEFAULT 'normal' CHECK (normal | emergency)`（C1-CON-08，C4 应急停止写 `emergency`，D0 Q-C2-D-06）；`operator_audit.action` 不加 SQL CHECK（取值由 C7 拥有，存储按模式校验）；
  3. 所有表带 `tenant_id`；
  4. `goal_leases` 增加 `epoch`（kill 接管按 `pg_blocking_pids` 与会话标记确认阻塞者，不缓存后端 id，R38）；
  5. `timers` 主键 `(goal_id, key)`，增加 `generation`、`cancelled_at`；
  6. `outbox`：`kind` 加 CHECK 约束（三种之一，C4-A15）；增加 `claim_token`、`claim_expires_at`、`last_claim_token`、`last_outcome`、`last_params_sha256`、`fingerprint`、`slot_held`、`spawn_intent_at`、`spawn_host`、`error_code`、`rearm_count`；
  7. `artifacts` 去掉 `goal_id`，增加 `written_at`；新增 `artifact_refs(tenant_id, goal_id, sha256, kind)`（无引用行的 blob 1 h 后回收，R27）；
  8. 新增 `schema_migrations`、`kill_requests(kill_id, scope, target, actor, created_at, completed_at)`、`kill_request_goals(kill_id, goal_id, processed_at)`、`event_deliveries(goal_id, consumer, goal_seq, count, first_at, last_at)`、`dead_letters(goal_id, consumer, goal_seq, detector, created_at)`（只追加，经 `withEmergencyTx` 写，R42）、`blob_leases(sha256, leased_until)`（R43，取代按修改时间回收）、`host_heartbeats(host_id, beat_at)`（C4 U4-7）。角色 `cimedic_owner`、`cimedic_app`，库 `cimedic`；全部表级授权在 `0001_init.sql`（C8 U4-25）。
- 之后的任何表结构变化只能以新迁移文件出现（C1-GATE-09 `closed-surface`）。
- 对 C1、GLOSSARY、其他 change 的增量写在 `phase0/review/register-updates-c2.md`。
