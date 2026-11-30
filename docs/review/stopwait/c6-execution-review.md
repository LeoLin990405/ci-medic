# c6-execution-review 冻结后的停等清单（H-18，2026-11-28）
冻结哈希：`085aa499de3ca26790b4d29fa6d68e09ffb264ed664143ad6234fea9cf96bcd3`
下面的内容是从最新两份 Critical 复核报告里**原样摘出**的，执行 Agent 没有做取舍。开发者遇到这些条目对应的部分时，不实现，写停等 QUESTION；测试者照现行规格文字写测试，并在报告里标出这些条目。

## 来源：`changes/c6-execution-review/reports/spec-auditor1-codex-c6-r4b-20261128-003526.md`

BLOCK：实际 exec 的计数仍可能误报，测试执行证据尚待裁决，修复新增的两个验收路径也无法按现行契约完成。  

### 未闭合（PARTIAL/OPEN）

| 来源 | 编号 | 结论 | 依据 |
|---|---|---|---|
| r4b3 ①②、接缝 S7 | ① R4b3-C2／② 4b3-C1、R44c ① | PARTIAL | `design.md:D-1/D-6`、`sandbox.md:SBX-02` 已把权威复核移至组 B 垫片调用 `execve` 前，与 C1 `CON-15` 对齐。`SBX-02a[g]` 新增的晚期漂移验收仍依赖无法按现行设计触发的暂停点，见本轮 C-1。 |
| r4b3 ①②、接缝 S5 | ① R4b3-C3／② 4b3-C3、R44c ③ | PARTIAL | `task-run.md:TR-12/12b` 已拆分 `notified`、`start` 和 `exec_failed`。但 `design.md:D-1` 明载，垫片发出 `X` 后、进入 `execve` 前被杀，也会满足「收到 `X`、管道关闭、无 `E`」并误写 `start`。D-8 另允许启动器先死亡而漏写。C7 `INT-02` 仍把 `start` 条数当作实际执行次数，`SBX-02a[k]` 的暂停点只覆盖 `X` 之前。 |
| r4 ①②、历次复核、简报 B | C-2、R48、L-01 | PARTIAL | C1 `CON-15`、C7 `FIX-01a[expected]` 与 `review-run.md:REV-05a/05b` 已对齐逐树期望的格式、生成与比对。两次运行读取同一受测命令的 TAP 可验证结果可复现，仍缺独立证据证明测试实际执行。登记表 L-01 待 Leo 裁决。 |

### 新 Critical

- **C-1 · 晚期快照复核的验收无法进入规定的暂停点。** `design.md:D-1` 将 `shim.after_go` 放在组 B 垫片内。`D-11` 要求该钩子依赖 `NODE_ENV=test` 和 `CIMEDIC_TEST_PAUSE_DIR`，又要求启动器在创建子进程前从子进程环境中删去两者。规格没有规定另一条传递渠道。按现行写法，`sandbox.md:SBX-02a[g]` 第二次运行无法在 pid 记录落盘、go 发出之后暂停垫片，因此缺少可执行的场景来验证 C1 `CON-15` 要求的这段安全交错。`[k]` 同样无法进入其前置暂停状态。
- **C-2 · 新增的审查 kill 场景要求停止通道领取一条不会入队的命令。** `sandbox.md:SBX-02a[k]` 要求 `requestKill(g)` 后由停止通道在 3 秒内清空活跃审查的组 B。C2 `artifacts-kill-audit.md:KILL-01` 和 C3 `state-machine.md:SM-04` 只为尚未退出的 Worker 入队 kill 停止命令。审查的停止通道要等 `run_review` 领取耗尽才由 R40 入队，结果也是 `checks_failed`。`review-run.md:REV-07` 规定原审查执行器在唤醒时自行停止，但该路径无法满足新场景指定的停止通道行为。按现行契约，场景要求的命令来源、时限和取消结果无法同时成立。

## 来源：`changes/c6-execution-review/reports/spec-auditor2-codex-c6-r4b-20261128-003641.md`

BLOCK：执行证据真实性仍待裁决，`start` 计数仍可能误报或漏报，新增的审查 kill 场景还依赖一条现行契约不会入队的停止命令。  

### 未闭合（PARTIAL/OPEN）

| 来源 | 编号 | 结论 | 依据 |
|---|---|---|---|
| r4 ①②、简报 B | C-2 / R48 | PARTIAL | `C1-CON-15` 定义逐树 `expected`，`C7-FIX-01a[expected]` 和 `C6-REV-05a/05b` 覆盖生成和比对。锁文件生成时两次读取同一受测命令的 TAP，只能证明报告可重复。主登记表的 L-01 仍待 Leo 裁决。 |
| r4b3 ②、简报 G | 4b3-C3 / S5 | PARTIAL | `design.md:D-1/D-8`、`task-run.md:C6-TR-12` 已区分 `notified` 和 `start`。`X` 在 `execve` 前写入，管道 EOF 也可能来自进程终止，所以 `X` 加 EOF 仍可误记一次实际执行。启动器在写入 `start` 前死亡仍可漏记。`C6-SBX-02a[k]` 只覆盖写 `X` 前的终止，`C6-TR-12b` 覆盖收到明确的 `E`。`R44c①` 记载了误报窗口，`R44c③`、`C7-INT-02` 和 `C8-TRAP-05` 仍要求按 `start` 精确计算实际执行。 |

### 新 Critical

- **4b4-C1：新增的审查 kill 场景要求由停止通道处理一条不会入队的命令。** `sandbox.md:C6-SBX-02a[k]` 要求对仍持有领取的 `run_review` 提交 `requestKill(g)` 后，由停止通道在 3 秒内停掉组 B。`artifacts-kill-audit.md:C2-KILL-01` 只为已入队 `start_worker` 且无退出事件的 Worker Task 创建 kill 停止命令。`commands.md:C2-CMD-05` 的审查停止命令只在 R40 耗尽回收时创建。按现行契约，此处应由持有 `run_review` 的执行器自查并停止，见 `C4-DSP-07` 和 `C6-REV-07`。场景应明确验收这条自停路径。若确实要求独立停止通道接手，须先裁决审查停止命令的入队条件。
