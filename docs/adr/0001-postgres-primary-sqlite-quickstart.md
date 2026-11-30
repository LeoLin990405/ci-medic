---
status: proposed
date: 2026-11-26
decision-makers: Leo
---
# Postgres 为唯一事实来源，SQLite 只用于快速上手

## Context and Problem Statement
宿主要无状态、可多副本、可崩溃恢复（设计稿 §4.2、§7），所有 Goal、Task、事件、租约必须有一个唯一的事实来源（`03` §1 第 1 条）。同时评委机器可能没有 Docker，需要一个零依赖的上手路径（`03` §1 第 7 条）。

## Decision Drivers
- 行锁、`FOR UPDATE SKIP LOCKED`、`LISTEN/NOTIFY`、advisory lock、角色权限（应用账户不能改事件）
- 15 分钟上手
- 两种后端语义一致可证明

## Considered Options
1. 只用 Postgres
2. Postgres 为主 + SQLite（`node:sqlite`）快速上手，两者跑同一套契约测试
3. 只用 SQLite

## Decision Outcome
选 2。Postgres 是 compose 模式和多副本模式的唯一事实来源；SQLite 只服务单进程 quickstart，用 `BEGIN IMMEDIATE` 获得全库串行化，以触发器保证事件只追加。两者实现同一个 Store 端口、通过同一套契约测试（C2-PORT）。

### Consequences
- 好：有 Docker 的走企业路径，没有 Docker 的也能跑。
- 坏：要维护两个适配器；SQLite 证明不了多副本语义（并发测试只跑 Postgres）。`node:sqlite` 在 Node 26 是 1.2 RC（`phase0/infra.md` §8），API 可能小改；不稳定时退回 `better-sqlite3`。

### Confirmation
C2 契约测试对两个后端参数化运行全部通过；C2 并发测试在 Postgres 上通过；`/readyz` 检查应用角色不能改事件。

## Pros and Cons of the Options
- 只用 Postgres：语义最简单；但没有 Docker 的评委跑不起来。
- 只用 SQLite：最易上手；但没有行锁和 SKIP LOCKED，多副本、租约 fencing 无从谈起，达不到 A 级要求。

## More Information
- 失败模式：SQLite 适配器做不完 → 按设计稿 §16.1 B 级降级，quickstart 改为 compose 起 Postgres，在 README 和 REPORT 写明。
- **Revisit when**：需要多机部署且 SQLite 路径无人使用；或 `node:sqlite` 在后续 LTS 中 API 破坏性变化。
