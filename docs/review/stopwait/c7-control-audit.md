# c7-control-audit 冻结后的停等清单（H-18，2026-11-28）
冻结哈希：`55cbe45b371741ca12448cad244d2ebde64c0dc1053a9a30ac6e1678a99e59a7`
下面的内容是从最新两份 Critical 复核报告里**原样摘出**的，执行 Agent 没有做取舍。开发者遇到这些条目对应的部分时，不实现，写停等 QUESTION；测试者照现行规格文字写测试，并在报告里标出这些条目。

## 来源：`changes/c7-control-audit/reports/spec-auditor1-codex-c7-r4b-20261128-003957.md`

BLOCK：执行后快照复核已对齐，但锁文件执行授权、kill 清理证据及生命周期契约仍有 Critical 未闭合。

### 未闭合（PARTIAL/OPEN）

| 来源 | 编号 | 结论 | 依据 |
|---|---|---|---|
| r4 ② N-C2、简报 B、4b ①② | R47、① 4b-C2、② 4b-C1 | PARTIAL | `INV-CTL-3` 与 C7b `05b/05d` 已允许最后复查后的零次或一次 exec，修复了原来强制一次的断言。`05d` 仍只明确要求独立确认组 B 为空，且没有覆盖已通知但尚未实际 exec 时被停止的交错。 |
| 简报 B、4b ①②、第二次 4b ①② | R48、① 4b-C1、② 4b-C2、4b2-C1、补丁树校验 | PARTIAL | `C7-FIX-01a check-drift-no-exec` 已要求 `--check` 在执行前拒绝与已审锁不符的输入。写模式仍只批准 argv，允许在当次计算的待审树中执行。`C7-FIX-01` 还要求执行已审锁中的每棵补丁树，却指定走只接受 `role: base` 的 `C7-INT-02`。`C1-CON-15a trusted-head` 明确要求这种调用拒绝。 |
| 简报 E/F、第二次 4b ①② | R52、C3 X-4 | PARTIAL | `C3-GOAL-01a` 已验证 18 键草稿，`C6-TR-09b` 已验收持久化覆盖值及默认值。`C7-API-04` 规定应用可信清单覆盖，但 C7 的提交装配仍未写明无覆盖时按 R52 将 C6 的 `4194304` 填入 `defaults.limits`。 |
| 第二次 4b ① | 4b2-C2 | OPEN | C7b `C7-KILL-05d` 和计时总则仍缺组 A 与完整标记扫描的独立确认。按 `C4-DSP-06a` 第 10 行和 R45a，组 B 为空不足以确认启动器已退出。 |
| 简报 G、H-18 | S5、R44c 计数 | PARTIAL | `C6-TR-12` 已分开 `notified` 和 `start`，C7a、C7b 也只按实际 exec 记录计数。`C7-INT-02` 第 7 步仍列旧记录类型，C7b `05d` 仍排除已通知但零 exec 的停止结果。 |
| 简报 G、H-18 | S13 涉及 C7 的接缝 | PARTIAL | `C8-TRAP-03c` 以客户端 `submitted_at + 60 s` 作为原 POST 不会再落库的证明。`C7-API-11` 的 8 秒从服务端开始存储工作后起算，未限制原 POST 最迟何时被服务端接收或接纳。该请求仍可在全局 kill 固定成员集之后落库。 |

### 新 Critical

- **接缝-C1｜预检日志的显式记录类型仍与 C6 矛盾。** `C7-INT-02` 第 7 步要求按 C6 D-8 写日志，却仍把 `kind` 列为 `start|signal|exit|refused`。当前 `C6-TR-12` 要求放行前写 `notified`，exec 失败时写 `exec_failed`，并将同一格式用于 `precheck`。按 C7 所列类型无法完整写出 C6 要求的记录。
- **接缝-C2｜区分通知与实际执行后，C7b 排除了合法的停止结果。** `C7-KILL-05d` 只接受放行前结束启动器，或放行后实际 exec 一次再停止。现行 R44c 和 C6 D-1 允许在 `notified` 落盘后、实际 exec 前停掉进程，此时有 `notified`、无 `start`，仍需确认组 B 清空。C7b 的计时总则要求对这个分支取清理证据，`05d` 却将其排除。两处须允许同一结果，并分别验证实际执行次数和回收是否完成。

## 来源：`changes/c7-control-audit/reports/spec-auditor2-codex-c7-r4b-20261128-004012.md`

BLOCK：运行后快照复核已闭合，写锁的宿主执行授权、全局 kill 生效点和启动竞态仍有 Critical。

### 未闭合（PARTIAL/OPEN）

| 来源 | 编号 | 结论 | 依据 |
|---|---|---|---|
| ①② r4、修订任务单 | C-2 / R37 | PARTIAL | `C2-KILL-02a` 与 C7b `C7-KILL-04b` 已覆盖准入串行化、终态成员置位及保留原终态。现行 `C2-KILL-02` 在 G2 固定成员、G3 才置 `kill_requested`。`kill.md:C7-KILL-02/02b [no-spawn-after-registration]` 仍承诺登记和置位同事务，并要求登记后即可拒绝 spawn。仅调用 C2 的 C7 无法兑现这项承诺。 |
| 修订任务单 | R47 | PARTIAL | C7b `C7-KILL-05/05d` 接受零次或一次 exec。登记表 R47 的 C7 验收仍要求后一窗口恰好一次。`05d` 也未共同断言 `C4-DSP-06a` 第 10 行要求的两条分支均在 3 秒内确认组 A、B 消失。 |
| 修订任务单、② 上上次 4b、② 上次 4b | R48 / 4b-C2、写锁宿主授权 | PARTIAL | `intake-and-fixtures.md:C7-FIX-01/01a [check-drift-no-exec] [unapproved]` 仍保证检查模式遇漂移零 exec。写模式的批准仍只绑定 `(fixture, command_id, argv_sha256)`，实际执行树由候选输入确定。`design.md:D-7` 的宿主限制层仍未隔离文件读取。获批 argv 因而可加载未经批准的候选代码。 |
| ② 上次 4b | 锁检查的补丁树执行 | OPEN | `intake-and-fixtures.md:C7-FIX-01` 仍要求经 `C7-INT-02` 执行锁内每棵树，而该入口固定 `role: base`。`C1-CON-15a [trusted-head]` 明确以 `base` 校验补丁树会被拒绝，`C7-FIX-01a [ok] [expected]` 无法按规定路径通过。 |
| 修订任务单追加项、② 上次 4b | R52 / C3 X-4 | PARTIAL | `C3-GOAL-01a` 已验证 18 键，`C6-TR-09/09b` 已定义并验证 4194304 默认值及覆盖后持久化和触发 L0。`http-api.md:C7-API-04` 只规定通用覆盖，C7 仍未落文由服务端装配该默认值。`C8-FIX-15e` 给定 1 MiB 上限后检查停止，未断言该值经 C7 的可信清单装配写入 `goal.received`。 |
| H-18 | S5 / R44c③ | PARTIAL | `C6-TR-12` 已区分 `notified`、`start` 和 `exec_failed`，C7a、C7b 已按实际 exec 计数。`C7-INT-02` 第 7 步仍把共享格式的 `kind` 列为 `start\|signal\|exit\|refused`。按该枚举写不出 C6 要求的放行及 exec 失败记录。 |
| H-18，C8 主责、C7 接缝 | S13 | PARTIAL | `trap-pack.md:C8-TRAP-03c [register-first]` 已增加晚到提交场景，但用客户端 `submitted_at + 60 s` 作不会再落库的证明。`http-api.md:C7-API-11` 的 8 秒从存储工作开始算，未约束客户端记时到请求抵达并进入存储的时长。原 POST 仍可在全局 kill 固定成员后开始存储并落库，槽却已被标为解决。 |

### 新 Critical

- **C7b 把合法的「已放行、未 exec」停止结果排除在验收之外。** `C6 design.md:D-1` 要求写入 `notified` 后才通知子进程继续，并明确允许子进程随后在 exec 前被停止，只有 `notified` 和退出记录。C7b 计时总则要求这类运行凭监督者确认组 B 为空来计时，但 `C7-KILL-05/05d` 只允许「放行前停止、零 exec」或「已放行、恰好一次 exec」，明文拒绝第三种结果。按 C6 正确停止并确认的运行仍会被 C7b 判为失败。
