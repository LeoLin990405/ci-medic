# ADR 草稿（阶段 0）

模板：MADR 4.0.0 完整模板（`MIT OR CC0-1.0`，https://adr.github.io/madr/ ），按 `03` §3.3 五个问题填写：Context and Problem Statement＝问题 1；Considered Options + Pros and Cons＝问题 2；Decision Outcome / More Information 中的「数据流」＝问题 3、「失败模式」＝问题 4；Confirmation＝问题 5。另加 `03` §5.5 要求的「Revisit when」。全部 `status: proposed`，Leo 批准后改 `accepted`。推翻时新写一份「取代 ADR-NNNN」，不改原文。

| # | 标题 | 关联 change |
|---|---|---|
| 0001 | Postgres 为唯一事实来源，SQLite 只用于快速上手 | C2 |
| 0002 | 每个 Goal 一个无空洞序号（行锁分配） | C2 |
| 0003 | 用 transactional outbox 执行副作用，不引入外部编排服务 | C2、C4 |
| 0004 | Super-agent 只做决定，由代码 Policy 批准、执行器执行 | C3、C5 |
| 0005 | 选择 pi 作为 Super-agent 运行时 | C5 |
| 0006 | 沙箱分级：container（主）与 worktree（快速上手） | C6 |
| 0007 | 契约以 JSON Schema 为源 | C1 |
| 0008 | gate 在临时克隆和最小环境中运行 | C1 |
| 0009 | kill 在同一事务里直接入队 stop_worker | C7、C3 |
| 0010 | 轨迹离线校验与链头外部锚定 | C7、C2 |
| 0011 | 功能开关在启动时求值并冻结 | C1 |
| 0012 | 先在行锁下持久化 spawn 意图，再在锁外启动进程 | C4、C6、C2 |
