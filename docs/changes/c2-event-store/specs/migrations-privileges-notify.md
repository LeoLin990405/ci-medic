# C2 specs: migrations, start-up checks, privileges, doorbells

### Requirement: C2-MIG-01 forward-only locked migrations
The system SHALL apply `migrations/NNNN_<name>.sql` in numeric order, each in its own transaction together with its `schema_migrations(version, name, sha256, applied_at)` row, holding one migration lock for the whole run (waiting at most 30 s); `npm run migrate` SHALL use only `MIGRATION_DATABASE_URL` and refuse to run without it; a later migration SHALL be applicable to a database at the previous version without any change to earlier files.

#### Scenario: C2-MIG-01a migration runs
- GIVEN 下表的情形
- WHEN `npm run migrate`
- THEN 结果如表

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| concurrent | 空库，两个进程同时迁移 | 都退出 0；每个版本一行 |
| failed | 测试目录里 `0002_bad.sql` 有一条会失败的语句；修正后再跑 | 第一次退出 78，`0001` 已登记、`0002` 未登记且已回滚；第二次退出 0 |
| no-url | 只有 `DATABASE_URL` | 退出 78，`MIGRATION_DATABASE_URL required`，不连接 `DATABASE_URL` |
| lock-timeout | 另一连接持有迁移锁不放 | 约 30 s 后退出 78，`migration lock timeout`，未执行任何迁移 |
| additive | 库在 `0001`；测试目录新增 `0002_add_col.sql`（只加一列） | 退出 0；`0001` 的文件与登记校验和都不变 |

### Requirement: C2-MIG-02 hosts never migrate and refuse unsafe databases
The system SHALL, in `store.start()`, before any lease or command is taken, check that the schema is at the latest version, every applied migration's checksum matches its file, and the connected role cannot UPDATE, DELETE or TRUNCATE `events` or `operator_audit`; any failure SHALL end the host with exit code 78 and a message naming the check; hosts SHALL never run migrations.

#### Scenario: C2-MIG-02a start-up check outcomes
- GIVEN 下表的数据库状态
- WHEN 启动宿主
- THEN 结果如表；失败行中 `goal_leases`、`outbox` 无任何写入

Examples:

| 行 | 状态 | 结果 |
|---|---|---|
| behind | 只执行了 `0001`，代码里有 `0002` | 退出 78，`schema behind: 1 < 2`；`schema_migrations` 不变 |
| checksum | 已执行的 `0001_init.sql` 被改一个字节 | 退出 78，`migration 0001 checksum mismatch` |
| owner | `DATABASE_URL` 是 owner 角色 | 退出 78，`events table is writable by app role` |
| ok | 迁移齐全、角色正确 | 启动成功；`migrationStatus()` 为 `current = latest`、`checksums_ok: true` |

### Requirement: C2-PRIV-01 least privilege per table
The system SHALL grant the application role `SELECT, INSERT` on `events` and `operator_audit`, `SELECT` only on `schema_migrations`, `SELECT, INSERT, UPDATE` on the other tables, and no `DELETE`, `TRUNCATE` or DDL anywhere; `appRoleCanMutateEvents()` SHALL return true when the connected role has UPDATE, DELETE or TRUNCATE on `events` or `operator_audit`.

#### Scenario: C2-PRIV-01a privilege checks
- GIVEN 下表的连接与语句
- WHEN 执行
- THEN 结果如表

Examples:

| 行 | 连接 | 语句 | 结果 |
|---|---|---|---|
| events | app | `UPDATE events …`、`DELETE FROM events`、`TRUNCATE events` | 都 `42501` |
| migrations | app | `UPDATE schema_migrations SET sha256='0'`、`INSERT INTO schema_migrations …` | 都 `42501` |
| other | app | `DROP TABLE events`、`DELETE FROM outbox`、`DELETE FROM timers` | 都报错 |
| owner | owner | `appRoleCanMutateEvents()` | true |
| app | app | `appRoleCanMutateEvents()` | false |

### Requirement: C2-NOTIFY-01 doorbells
The system SHALL signal `goal_events` with the goal_id after every committed transaction that appended events and `commands_ready` after every committed transaction that enqueued or re-armed a command, reconnect the listener within 1 s after it drops, and never lose an event or command because a signal was lost (consumers also poll, C4).

#### Scenario: C2-NOTIFY-01a doorbell timing
- GIVEN 订阅下表的通道
- WHEN 另一连接执行下表的提交
- THEN 结果如表

Examples:

| 行 | 通道 | 提交 | 结果 |
|---|---|---|---|
| goal | `goal_events` | 追加事件 | 500 ms 内收到该 goal_id |
| commands | `commands_ready` | 入队 `stop_worker` | 100 ms 内收到 |
| rearm | `commands_ready` | 重新激活一条停止命令 | 100 ms 内收到 |
| reconnect | `goal_events` | 先用 `pg_terminate_backend` 断开监听连接，1.5 s 后追加 | 3 s 内收到 |
