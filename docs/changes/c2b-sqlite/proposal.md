PRD: docs/prd/ci-medic.md
change-type: feature

# c2b-sqlite — 提案（存根）

**风险等级：高**（`03` §8.1 第 4 条数据库迁移与事件格式；第 2 条只追加等隔离保证；第 7 条依赖 `node:sqlite`，Node 26.13.1 内置，稳定性 1.2 RC）。

**阶段 0 只写这份存根：不写完整规格、不审计。** 开赛后若时间允许再按 `03` §3 补全规格、送两审、经 Leo 批准后开发。

## 为什么从 C2 拆出

- Leo H-05（范围收敛，amendments-register R15）：SQLite 适配器是设计稿 §16.1 的 B 级内容，可以降级；放在 C2 里会让 C2 的规格和测试量翻倍（C2 v2 有 160 个场景，其中约三成只为双后端等价而存在），并且让 C2 的合并依赖一个可降级的部分。
- 拆出后 C2 只交付 A 级的 Postgres 适配器和内存 fake，`scenario-map` 与归档规则在 C2 内总能满足；SQLite 不交付时不需要修订 C2 的规格。

## 范围（开赛后补全规格时以此为界）

- `src/infra/store/sqlite/`：实现 C2 定义的全部存储端口（`EventStore`、`EventReader`、`ArtifactStore`），通过 C2 的**同一套契约测试**（参数化增加 `[sqlite]` 一侧），并在 C2 的 `EventStoreFactory` 中注册 `sqlite` kind（扩展点：工厂注册表，`03` §5.7，不改 C2 已有实现）。
- 语义映射：写事务 `BEGIN IMMEDIATE`；`events`、`operator_audit` 的只追加由触发器保证（含 `INSERT OR REPLACE` 冲突替换的防护）；`goal_events`、`commands_ready` 门铃以逐 Goal 比较 `last_seq` 的轮询实现；单进程锁使用进程退出即释放的 SQLite 文件锁（`realpath` 防别名）；快照读在同一读事务内分页。
- 从 C2 v2 移来的场景（ID 见 C2 `reports/planner-response-r3-*.md` 的对照表）：`C2-SEQ-02b`、`C2-NOTIFY-01b`、`C2-CMD-10b`、`C2-SQLITE-01a/01b/02a`、`C2-CHAIN-03a`（跨后端哈希相等），以及两份 v2 审计中只针对 SQLite 的发现（Codex v2 I-6，Kimi v2 I-5）。
- 配置：`CIMEDIC_STORE=sqlite` 由 C1 当前拒绝（`store sqlite not available`）；本 change 交付时改为接受（C1 配置键的增量）。
- 文档：README 的「只装 Node」quickstart 路径（PRD M7 的加分路径）。

## 不做

- 多进程共享同一 SQLite 文件（显式拒绝）。
- 任何对 C2 端口、契约测试语义或迁移顺序的修改；需要时另提 C2 的新 change。

## 依赖

C2（端口、契约测试、工厂、迁移内容）；C1（配置键）。

## 备选方案

- 保留在 C2 内：见「为什么拆」。
- 用 `better-sqlite3` 13.2.0：原生模块，增加评委上手的编译风险；补全规格时再比较。
- 完全不做 SQLite、quickstart 永远依赖 Docker：这是 c2b 不交付时的实际状态，README 与 REPORT 如实写明。
