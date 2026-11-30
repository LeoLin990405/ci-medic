---
status: proposed
date: 2026-11-26
decision-makers: Leo
---
# 功能开关在启动时求值并冻结

## Context and Problem Statement
`03` §5.3 要求功能开关集中在 `config.flags`、有 schema 校验。OpenFeature server SDK 的求值 API 是异步的，而工作流在纯函数和同步路径里需要读开关；安全相关开关（`sandbox.container`、`worker.real`）读取失败时，如果默认为关闭，就会落到更弱的隔离。

## Considered Options
1. 端口改为异步，运行期每次求值
2. 启动时用 OpenFeature（`@openfeature/server-sdk` 1.23.0 + `TypedInMemoryProvider`）一次性求值全部开关，冻结为同步映射；安全相关开关求值失败即启动失败；每个 Goal 创建时写入 `flags_snapshot`
3. 自写同形接口

## Decision Outcome
选 2。72 小时版不做热更新；改开关需要重启，已有 Goal 沿用自己的快照。

### Confirmation
C1 开关场景：全部默认关闭；未知开关启动失败；安全相关开关求值失败启动失败；快照六键齐全。

## More Information
- **Revisit when**：需要不重启切换开关。
