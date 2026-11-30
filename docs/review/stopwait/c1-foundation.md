# c1-foundation 冻结后的停等清单（H-18，2026-11-28）
冻结哈希：`b4de91eacde02c6ed05b83b9d29393a6bdee49da189e3700459dfd26029c4ab2`
下面的内容是从最新两份 Critical 复核报告里**原样摘出**的，执行 Agent 没有做取舍。开发者遇到这些条目对应的部分时，不实现，写停等 QUESTION；测试者照现行规格文字写测试，并在报告里标出这些条目。

## 来源：`changes/c1-foundation/reports/spec-auditor1-codex-c1-r4b-20261128-002555.md`

BLOCK：R39a、外部验收退出码和快照失败退出码已对齐，但快照内容仍可能在执行期间被改写，两处新增的门禁与执行计数契约也无法同时满足。

### 未闭合（PARTIAL/OPEN）

| 来源 | 编号 | 结论 | 依据 |
|---|---|---|---|
| r4 ①②、历次 r4b、H-18 | R4-C2／C-02／R44b 执行快照，S6、S7 | PARTIAL | `C1-CON-15`、`C6-SBX-02a [g]、[i]` 已闭合 S6、S7：权威复核位于 `execve` 紧前，执行前拒绝为零次 exec，执行后发现不符则丢弃结果。但 `[i]` 仍明确允许同账号进程在执行期间改写快照并在复核前恢复原状，最终结论可照常通过。前后两次哈希不能证明实际读取的内容一致。 |
| H-18 接缝 | S5 实际 exec 计数 | PARTIAL | R44c 与 `C6-TR-12` 已区分 `notified` 和 `start`，`C7-INT-02` 已按后者计实际执行。但 R44c 明示存在把未执行记成已执行的路径，见下文。 |

### 新 Critical

- **S11 修订后，C8 的 D9 自检仍无法按规格通过。** `c8-ship/tasks.md:D9` 要求 `GATE PASS <D> self-check`，同时明确录像在之后的 D10 才产生，D9 只预跑八个外部场景。`C1-GATE-04` 对自检没有豁免，仍要求每个 `MODE: external` 场景都有同一 SHA 的可信 PASS 记录。D9 缺录像场景的记录时，`[external-missing]` 明确判失败。应明确自检外部场景的处理方式，并保持正式门禁对同 SHA 记录的要求。
- **S5 修订把可能未发生的 exec 用作精确执行计数。** R44c ① 和 `c6-execution-review/design.md:D-1` 明确记载，垫片写确认字节后、实际 `execve` 前若被终止，也会写出 `start`。R44c ③、`C6-TR-12` 与 `C7-INT-02` 却要求把 `start` 作为已发生 exec 的证明。该交错下，实际次数为零，契约计数为一。应把无法区分的结果标为未确认，或采用能证明实际 exec 的事件来源。

## 来源：`changes/c1-foundation/reports/spec-auditor2-codex-c1-r4b-20261128-002610.md`

BLOCK：R39a、退出状态来源和 local-ci 退出码已对齐，但快照完整性与录像验收流程仍有 Critical，签发改动还引入了跨权限读取风险。

### 未闭合（PARTIAL/OPEN）

| 来源 | 编号 | 结论 | 依据 |
|---|---|---|---|
| 第 4 轮①②及追溯项 | R4-C2、C-02、C-4、N-C2 | PARTIAL | `contracts-v1.md:C1-CON-15a[snapshot-tamper]` 排除 `.git/` 和符号链接，并覆盖执行前后复核。`C6-SBX-02a[i]` 仍明确允许同账号进程在运行中改写快照、退出前恢复原内容，且结果照常接受。作者将这一风险列为冻结后的停等项。 |
| H-18 | S11 | PARTIAL | `C1-GATE-04a[external-record]` 已覆盖录像只读交接，C8 `tasks.md:A1a、A4a` 已对齐正式验收顺序。但 `D9` 仍要求录像前得到 `GATE PASS <D> self-check`，`D10` 又必须等 `D9`。`C1-GATE-04[external-missing]` 要求同 SHA 的正式外部 PASS 记录，未给自检延后处理录像场景的路径。 |

### 新 Critical

- **签发者可被引向投递目录之外的文件。** `gate.md:C1-GATE-04` 的 S12 条款要求 PM 身份为候选可写目录里的产物计算 SHA-256，并把摘要写入正式回执。该条款未限定只读取目录内的普通文件，也未拒绝符号链接和特殊文件。按路径直接读取时，runner 可代隔离账号读取其无权访问的文件并公开摘要，也可能在命令已退出后卡在产物读取上。应限制产物读取范围、类型、大小和时限，并验收越界路径与特殊文件在读取前被拒绝。
- **local-ci 的生命周期格式无法同时满足 C7 和 C6 的契约。** 修订后的 `C7-INT-02` 第 7 步仍将 `kind` 列为 `start|signal|exit|refused`，同时要求遵循 `C6-TR-12`。后者要求放行写 `notified`、执行失败写 `exec_failed`，且 `start` 行数不得超过 `notified`。一次成功预检按 C7 的枚举可写 `start` 却无法写 `notified`，按 C6 则必须两者都写。应删除 C7 的独立枚举，并让预检场景断言放行、实际执行及执行失败分别留下什么记录。
