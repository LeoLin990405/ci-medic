# C6 execution-review — 设计（v4b-seam）

标注：**事实**＝设计稿、PRD、核对笔记写明的；**假设**＝本规格的选择；**待验证**＝开发时实测。v3 按 H-05 收窄到 A 级（mock + worktree + 确定性审查），容器与真实 Worker 移到 `c6b-container-sandbox`。v4b（H-12，只修 Critical）按登记表 R40、R41、R44～R48 修复第 4 轮的 Critical：准入只约束启动与放行；放行前持久化放行授权；可信命令统一走 `runTrustedCommand`；进程归属改为「pgid + 环境标记」。v4 处理第 3 轮两份审计与第 4 轮待办：启动顺序完全按 C4 的两段式启动；审查的通过依据改为锁文件里预先登记的期望结果；进程组回收补上「启动器与组长都已不在」的分支。逐条记录见 `reports/planner-response-r4-*.md`。

## 1. 对照 `03` §1 原则

| # | 原则 | 涉及？ | 怎么满足 |
|---|---|---|---|
| 1 | 真相只在 Postgres | 是 | TaskRun、ReviewRun 的状态来自事件流和 outbox 命令记录（`spawn_intent_at`、`spawn_host`、`claim_token`）；磁盘上的 `.cimedic/` 只放 pid 提示和生命周期记录，用于发现进程，不是事实来源 |
| 2 | 一个目标一个推进者 | 间接 | 执行器不推进 Goal；所有写入经 claim fencing（C2 `appendCommandEvents`、`completeCommand`） |
| 3 | Super-agent 只做决定 | 是 | 执行器只执行三种命令；Worker 种类、沙箱等级、验收 argv 来自配置、`goal.received` 快照和可信清单 |
| 4 | 分层单向 | 是 | `execution/domain`、`review/domain` 无 IO；git、`ps`、文件系统、TAP 解析只在 `adapters/`；具体适配器只被本上下文的工厂模块和装配入口 import（C1-ARCH，`adapter-only-via-factory`） |
| 5 | 成熟组件、MIT 兼容 | 是 | 只用 git、Node 内置测试运行器；没有新 npm 依赖 |
| 6 | 出错时安全关闭 | 是 | 树不在登记集合里 → 不在 worktree 执行；无法确认旧进程已消失 → 不释放、不重启；静态检查失败 → 不执行候选代码；任何检查异常 → 该项失败；日志和事件不带路径、堆栈、凭证 |
| 7 | 15 分钟上手 | 是 | mock + worktree 不需要 Docker 和 Worker key |
| 8 | 评测诚实 | 是 | C6 没有 LLM 行为（eval.md「不涉及」）；真实 Worker 的修复率与安全题移到 c6b，不在 C6 里虚报 |

## 2. 对照 `03` §5 工程实践

| 实践 | 怎么落实 |
|---|---|
| 5.1 契约优先 | 命令与结果事件按 C1-CON-05/07；新增见 `review/register-updates-c6.md` |
| 5.2 六边形 | 端口：`WorkerRunner`、`Sandbox`、`Vcs`、`ProcessControl`；每个有 `fake` |
| 5.3 小批量 + 开关 | v3 一次合并；`worker.real`、`sandbox.container` 打开即启动失败（工厂无对应 kind），由 c6b 注册后才可用 |
| 5.4 可观测与可靠 | 每个 TaskRun / ReviewRun 一个 span；端口表 §4；所有副作用带幂等键；进程生命周期记录器（D-8） |
| 5.5 ADR | ADR 0006（沙箱分级）已含 worktree=导出目录、真实 Worker 只在 container；ADR 0012（spawn 意图，Planner 起草）引用本设计 D-3 |
| 5.6 工厂 | `WorkerRunnerFactory.create(kind ∈ {mock, fake}, config)`、`SandboxFactory.create(kind ∈ {worktree, fake}, config)`；显式注册表，一行一个 kind；`create()` 不做 IO，起进程放在返回对象的 `start()`；`Sandbox.prepare()` 返回 `{workspace, dispose}`，`WorkerRunner.start()` 返回 `{handle, dispose}`，`dispose` 挂在 C4 的每 Goal 作用域上 |
| 5.7 开闭 | 扩展点：两个工厂的注册表（c6b 新增 `container`、`claude-code` 只需注册，不改 C6 实现）；审查检查是规则表（新增检查 = 新增一个纯函数 + 契约里的 `check_id` 新版本）；L0 资源限制是表驱动（新增资源 = 新增一行）。本 change 是新建，不修改已有实现 |

## 3. DDD

### 3.1 TaskRun（Execution 上下文的聚合）

身份 `(task_id, outbox_id)`。状态迁移（只允许这些边）：

```
claimed ─beginSpawn ok─▶ intent ─OS spawn─▶ running ─主进程退出─▶ draining ─组已空─▶ snapshotted ─▶ completed
claimed ─beginSpawn 拒绝─▶ cancelled        intent ─复查到 kill/停止─▶ cancelled
running ─我方停止─▶ stopping ─组已空─▶ completed       任一状态 ─claim 失效─▶ abandoned（先停掉自己的进程）
recover: 有意图 ─确认进程已空─▶ completed(crashed) │ 无法确认 ─▶ unconfirmed（不完成）
```

| 不变量 | 内容 | 测试 |
|---|---|---|
| INV-TR-1 | 一个 TaskRun 最多启动一次 Worker 进程；`spawn_intent_at` 一旦提交，永不再 spawn | C6-TR-03a |
| INV-TR-2 | 退出原因、diff、文件清单、scope 结论只由宿主计算 | C6-TR-05a、TR-06a |
| INV-TR-3 | `scope_ok` 在写任何宿主 git 对象或 artifact 之前，在执行环境清空后的快照上判定 | C6-TR-06a、06b |
| INV-TR-4 | Worker 看不到任何 `.git`；宿主 git 命令只作用于宿主私有仓库 | C6-INT-01a、01b |
| INV-TR-5 | worktree 中只执行树哈希属于 `TRUSTED.lock` 登记集合的内容 | C6-SBX-02a |
| INV-TR-6 | kill、停止请求、Goal 终态、Worker 次数用尽任一成立时，Worker 不被放行（`beginSpawn` 在 Goal 行锁下判定；放行前在同一同步代码块内复查） | C6-TR-02a |
| INV-TR-7 | 快照前执行环境已无存活进程（启动器对 Worker 进程组 SIGKILL 并确认为空） | C6-TR-09a |
| INV-TR-8 | 只向按 D-3 归属判定属于本 TaskRun 的进程发信号；归属无法证明时不发信号、不完成、不释放 | C6-TR-03b、STOP-01b |
| INV-TR-9 | 每个 Worker 在 L0 限制内运行，超限由启动器强杀，不依赖 Worker 配合 | C6-TR-10a |

### 3.2 ReviewRun（Review 上下文的聚合）

身份 `(task_id 审查任务, outbox_id)`。状态：`claimed → static_checked → (rejected | intent → base_run → head_run → judged) → completed`；任一状态 → `cancelled`（kill）/ `timed_out` / `interrupted`（恢复时发现已有意图）。

| 不变量 | 内容 | 测试 |
|---|---|---|
| INV-RR-1 | 七项都 ok 才发 `review.passed`；`failed` 恰好等于 `ok: false` 的集合；通过结论与锁文件期望结果一致 | C6-REV-02a、02b、05b |
| INV-RR-2 | 测试在全新导出的副本里运行；**测试文件一律取自 base** | C6-REV-05a |
| INV-RR-3 | 静态检查任一失败时，不执行任何候选代码 | C6-REV-10a |
| INV-RR-4 | 可能被放行过（存在放行授权文件、`review.started` 或生命周期 `notified`/`start` 记录）就不自动重跑；只有在能证明从未放行（没有授权文件）时才可以重跑 | C6-REV-08a |
| INV-RR-5 | 只在执行树属于登记集合时运行测试（worktree） | C6-SBX-02a |

### 3.3 防腐层

mock Worker 的输出格式只在 `src/execution/adapters/worker/mock/`；`ps` 输出只在 `adapters/process/`；TAP 只在 `src/review/adapters/tap/`，对外是 `TestResults{tests: [{id, status}], plan, exit_code}`。

## 4. 端口的超时、重试、取消、降级

| 端口 / 执行器 | 超时 | 重试 | 取消 | 降级 |
|---|---|---|---|---|
| `start_worker` 执行器 | 执行硬截止 690 s（C1-CON-07：准备 ≤ 60 s + Worker 墙钟 600 s 自 `worker.started` 起 + 收尾 ≤ 30 s） | 只在 `beginSpawn` 之前可重试；之后永不 spawn | `onWake`（门铃 + 250 ms）复查 `assertLive`；kill → 2 s 宽限 | 无 |
| `WorkerRunner.start()`（启动器握手） | 启动器须在 5 s 内回报「已加探针锁、已写并 fsync `launcher.json`、等待放行」，否则执行器 SIGKILL 启动器、确认消失后以 `worker.exited{crashed, detail: "launcher handshake timeout"}` 完成（意图已登记，不再 spawn） | 否 | 放行前：结束启动器；放行后：停止流程 | 无 |
| `stop_worker` 执行器 | 15 s | 幂等，可重试 | 不适用 | 不重新做信任校验；按 D-3 的停止循环（先组 A、重读记录、再组 B、标记扫描）与身份核验判定：三项都为空 → 已停；有 pgid 匹配、但标记读不到或无法区分复用 → 未确认（`confirmed_gone: false`） |
| `run_review` 执行器 | 360 s | 只在意图之前可重试 | kill → 3 s 内中止 | 无 |
| 启动器 `cimedic-launcher` | 墙钟由它计时（`limits_snapshot.worker_timeout_ms`） | 否 | 父管道断开 → 1 s 内结束 Worker 组 | 无 |
| `ProcessControl.scan/signal` | kill 路径单次 300 ms、整条「扫描→信号→确认」串行路径 ≤ 700 ms（不含宽限）；其他 5 s | scan 失败 → 不完成命令（`retry`） | 不适用 | 无法确认 → `worker_unconfirmed` |
| macOS `sandbox-exec`（worktree 的写入边界，见 D-10） | 随 Worker 进程生命周期 | 否 | 随进程组结束 | 不可用（非 macOS 或被弃用移除）→ 只有启动器的 L0 与「只执行登记树」两道防线；`/readyz` 的 `sandbox` 检查报告 `write_confinement: none`，不阻止启动（worktree 只运行登记过的仓库代码） |
| `Sandbox.prepare`（worktree） | 30 s | 否 | `dispose` | 无（container 不在 C6） |
| `Vcs`（宿主 git） | 每条 30 s | 否 | 进程组信号 | 失败 → `dead{executor_failed}` |
| 验收命令 | base ≤ 120 s；head ≤ 截止剩余 | 否 | 进程组信号 | 无 |

## 5. 关键决定（五问）

### D-1 执行器协议：完全按 C4 的两段式启动（R1、C4-DSP 开头）

1. **问题**：第 3 轮审计（两份 N-C1/C-4）：C6 在启动启动器之前复查，C4 要求启动器登记之后、放行 Worker 之前复查；同一注入点 `disp.after_os_spawn` 两边对 Worker 启动次数的要求相反。
2. **方案**：**照搬 C4 的五步**（选），C6 只实现其中的启动器与执行器侧：① `ctx.beginSpawn()`（Goal 行锁下核对 claim 当前、kill 未生效、非终态、无停止命令、Worker 次数未超，写 `spawn_intent_at`、`spawn_host`）；② spawn 启动器（OS spawn）：启动器立刻对互斥探针 `<data>/probe/<task_id>.lock` 加排他锁，写并 fsync `<workspace>/.cimedic/<outbox_id>/launcher.json` = `{launcher_pid, launcher_start（亚秒）, pgid_A, outbox_id}`（R45a ①：此时组 B 还不存在，所以只记启动器自己的身份），经管道回报 `ready`，然后**等放行信号**，此时 Worker 还没有执行；③ 执行器 `ctx.assertLive()`；④ 与 ③ 在同一同步代码块内（无 `await`）：live 且无 kill、无停止、非终态 → 写放行；否则关闭管道，启动器结束自己；⑤ 追加 `worker.started`（或 `review.started`）。**「放行」之后（R45a ②）**：启动器以 `detached` 方式 spawn 本仓库的 **exec 垫片** `node <repo>/src/execution/exec-shim.js`（新会话即新进程组 B，pgid_B = 垫片 pid；环境带 `CIMEDIC_OUTBOX_ID`；fd 3 = 「go」管道，fd 4 = 状态管道）；垫片一启动就把 fd 4 重新打开为带 `O_CLOEXEC` 的描述符并关闭原 fd 4，然后**阻塞在 fd 3 上**；启动器写并 fsync `{worker,review}.pid` = `{pgid_B, leader_pid, leader_start（亚秒）}`（测试暂停点 `launcher.after_pid_record`），之后先追加并 fsync 生命周期 `notified` 行，再写「go」（所以「没有 `notified`」⇒ go 从未发出 ⇒ 一定没有 exec）；垫片读到 EOF（启动器已死）就在状态管道写 `A` 后 `_exit`、不 exec。垫片 exec 用 `process.execve`（同一 pid，组长身份不变）。所以组 B 的身份记录落盘严格先于 Worker 或测试进程的第一条指令。启动器本身留下来做监督者（D-3）。
   - **exec 紧前的权威复核与 exec 确认**（S7、S5；R44a ①、C1-CON-15）：垫片读到「go」后（测试暂停点 `shim.after_go`，只在 `NODE_ENV=test`，位于复核**之前**）：可信命令 → **同步**调用 `verifyWorkCopy`；不一致 → 状态管道写 `M`、`_exit`，不 exec；一致 → 状态管道写 `X`，紧接着 `process.execve(argv[0], argv, env)`。复核与 execve 之间只有这一次管道写（无 `await`、无暂停点、无落盘）。execve 失败会抛错 → 写 `E`、`_exit`。启动器按状态管道判定：收到 `X` 之后管道关闭（`O_CLOEXEC` 在 execve 成功时关闭它）且没有 `E` → 写 `start`；收到 `M` → `refused{snapshot_mismatch}`；`E` → `exec_failed`；`A` 或什么都没收到就关闭（垫片在 `X` 之前被杀）→ 只有 `exit` 行，没有 `start`。Worker 也经垫片，但跳过复核。传给 execve 的环境去掉 `CIMEDIC_TEST_*` 变量。**剩余窗口**：写 `X` 与 execve 系统调用之间若垫片被 SIGKILL，会记一条 `start` 而实际没有 exec（保守方向：多记不漏记，REV-08 照样不重跑）；这一步只有一个系统调用，没有暂停点，测试不构造它。
   - **待验证**：Node v26.13.1 的 `process.execve` 可用（Node 23.11 起提供，POSIX）；在 macOS 上把 fd 4 重新打开为 `O_CLOEXEC` 的做法（`/dev/fd/4`）实测可行。不可用时退路是由启动器复核后再写「go」：复核与 exec 之间就多了跨进程的 go 管道传递，需交 integrator 更新 R44a，所以退路要先上报，不能直接用。
   - **可信命令的放行后顺序**（取代 v4b3 的「fork 前复核」，S7）：放行 → spawn 垫片（组 B）→ pid 记录 fsync → fsync `notified` → 写 go → 垫片复核 → `X` → execve → 启动器记 `start`。复核在 exec 紧前，pid 记录和全部暂停点都在复核之前。
   - **钩子含义**（R45a ④，与 C4-FAULT 统一）：`disp.after_begin_spawn` = 意图已落盘、**启动器尚未启动**；`disp.after_os_spawn` = 启动器已起、`launcher.json` 已写、尚未放行；`disp.between_recheck_and_release` = 复查通过、放行尚未发出。
   - **放行前的复查与授权**（R47、R4-C2、U4-10(b)(c)）：④ 的复查是 `ctx.assertLive()`（C2 在 Goal 行锁下读）；通过后执行器先写并 fsync `<workspace>/.cimedic/<outbox_id>/release_authorized`（审查为 `<data>/reviews/<task_id>/.cimedic/<outbox_id>/release_authorized`，内容 `{run: worker|base|head, authorized_at}`，文件与目录都 fsync），然后才向启动器写放行信号。「没有授权文件」⇒ 一定从未放行；有授权文件 ⇒ 可能已放行（恢复时按已放行处理）。暂停点：`disp.before_begin_spawn`、`disp.after_begin_spawn`、`disp.between_recheck_and_release`（复查通过之后、写授权之前），同位置各有 `ctx.hit(...)` 的 kill 点。放行并追加 `worker.started`（或 `review.started`）之后**立即**再 `assertLive()` 一次。「最后一次复查通过」与「放行」之间提交的 kill 原理上挡不住：Worker 至多启动一次，按 M5 停掉，结果 `killed`（审查为 `review.rejected{cancelled}`）。
   - **准入只约束启动与放行**（R4-C1）：树、argv、沙箱等级的核对只在 `execute` 的准备阶段（`beginSpawn` 之前）和每次放行之前做。`stop_worker`、`recover`、`cleanup` **不重新做信任校验**，只按持久化的命令身份（`outbox_id`、`spawn_intent_at`、`spawn_host`）和进程归属（D-3）执行——否则清单漂移会把停止通道一起封死。
   - **意图登记之后不能 `dead`**（C2 V2）：`beginSpawn` 之后发生的任何失败（握手超时、放行前绑定漂移、快照核对失败）都只能经 `cleanup` 确认后以 Completion 结束（Worker：`worker.exited{crashed, detail}`；审查：`review.rejected{checks_failed}`，见 D-5），或 `retry`。
3. **数据流**：放行前发现 kill/停止/终态/预算耗尽 → `worker.exited{cancelled}`（Worker 从未执行）；发现 `not live` → 结束启动器、不写；放行后的 kill → 2 s 宽限停止 → `killed`；放行后的普通停止或终态 → 5 s 宽限 → `killed`（C1 定义；C4-DSP-06 写的 `cancelled` 已登记 U5 待 C4 改）。运行中的输出、进展经 `ctx.appendProgress`；结果经 Completion 由 Dispatcher 提交；`worker.exited`、`task.evidence` 只由本执行器写（R3），唯一例外见 C6-TR-08（R22）。
4. **失败**：③④ 之间被挂起超过租约（C4 design D-3 的唯一残余窗口）：恢复者按同机痕迹结束旧启动器，旧执行器之后写放行会失败。
5. **验证**：C6-TR-02a（放行前各种拒绝，Worker 执行 0 次）、TR-03a（各注入点，与 C4-DSP-05a 同一张表的同一计数口径：Worker 执行次数 = 生命周期日志中 `kind: start` 的行数）。

### D-2 工作区是导出目录

1. **问题**：git worktree 共享 `.git`，Worker 可让宿主执行代码。
2. **方案**：`<data>/workspaces/<task_id>/tree/` 为 `git archive` 导出，无 `.git`；`<data>/workspaces/<task_id>/.cimedic/<outbox_id>/` 放 pid 提示、生命周期日志、放行记录（A7-24、A8-29）。C4 文字中的 `meta/worker.pid` 按此改名（U-r4-3）。
3. **数据流**：worktree 下 Worker 与宿主同 UID，**能**访问 `.cimedic/` 和集成仓库——所以 worktree 只执行已登记的内容（D-6），macOS 上另加 `sandbox-exec` 写入边界（D-10）。
4. **失败**：限额：变化文件 ≤ 500、单文件 ≤ 1 MiB、总量 ≤ 50 MiB；不跟随符号链接；路径无法用 C1 路径模式表示 → `<limits:unrepresentable_path>`；超限路径本身合法但放不进标记（例如含空格）时，写不带路径的标记（`<limits:file_size>`）加上该路径本身作为一项。
5. **验证**：C6-INT-01、C6-TR-06a。

### D-3 启动器：监督者、L0、进程组回收

1. **问题**（第 3 轮两份 C-3、N-I3/N-I4）：启动器与组长都已不在、组里只剩无标记的后代时，v3 把「找不到标记进程」当作已停；L0 用逐进程限制和采样，无法证明组级合计受限，也没说清哪些是同步强制、哪些按观测触发。
2. **方案**：
   - **监督者**：启动器（本仓库 `src/execution/launcher.js`，命令行 `--outbox <outbox_id> --marker cimedic-run-<id>`）在放行后经 exec 垫片把 Worker 启动到新进程组 B，自己留在执行器的子进程里，持有 B 直到确认 B 为空才退出。放行、每次发出的信号、Worker 退出、组为空，都按时间顺序写进生命周期日志（U8-11）。
   - **L0 的两类限制**（设计稿 §11.1）：

     | 限制 | 方式 | 承诺 |
     |---|---|---|
     | 墙钟 | 启动器计时（自放行起 `worker_timeout_ms`），到点 SIGKILL 组 B | 到点后 ≤ 1 s 组为空 |
     | 单进程 CPU 时间 | 同步：对 Worker 设 `RLIMIT_CPU`（子进程继承） | 内核强制 |
     | 组合计 CPU、合计内存（RSS 之和）、成员数、`tree/` 磁盘占用、输出量 | 观测：每 250 ms 用一次 `ps -axo pid,pgid,time,rss` 和一次有界目录统计（最多遍历 5000 项，超过即判超限）求组 B 的合计 | **从首次观测到越界起** ≤ 1 s 组为空；两次采样之间的短时尖峰可能漏检——这是观测型限制的已知局限，写进 SAFETY.md |

     超限 → 启动器 SIGKILL 组 B、向执行器报告 `{resource, observed, threshold}` → 执行器先追加 `guard.escalated{level: terminate, detector: resource_<x>}` 再以 `worker.exited{crashed, detail: "l0_<x>"}` 完成（R25；C3 据此 `stopped(runaway_detected)`，不重试）。阈值：墙钟取 `limits_snapshot.worker_timeout_ms`；输出字节上限取 `limits_snapshot.guard_output_bytes_max`（R52：C6 定义默认值 **4194304**，C3 的 `Goal.create` 照填，测试装配的 `limits_override` 由 C7 写进快照；检测器只读快照里的值）；其余取 C6 启动器的常量表 `LauncherConfig`（测试装配可调小）：`cpu_seconds 600`（单进程 `RLIMIT_CPU` 与组合计共用此值，单位 CPU 秒）、`rss_mib 1024`（组合计 RSS，MiB）、`pids 64`（组成员数）、`disk_mib 50`（`tree/` 占用，MiB）、`output_lines 2000`；`guard.escalated` 的 `observed`/`threshold` 使用同一单位。超限的 `guard.escalated` 与 `worker.exited` 在**同一次** `completeCommand` 中按此顺序提交，不会只出现后者（D0 Q-C6-D-03）。【待验证】默认值在 fixture 上不误伤，开发 D2 实测。
   - **生命周期上限**：启动器 stdin 断开（执行器所在宿主死亡）→ 1 s 内结束组 B，再结束自己。
   - **进程组与两段身份记录**（R45、R45a）：启动器留在自己的进程组 A；Worker（或审查测试进程）在放行后作为子进程放进新进程组 B（`setpgid`）；启动器持有探针锁，B 继承该文件描述符。身份记录分两段：放行前 `launcher.json`（启动器身份）；放行后、exec 前 `{worker,review}.pid` = `{pgid_B, leader_pid, leader_start}`。`leader_start`、`launcher_start` 在 Linux 取 `/proc/<pid>/stat` 的启动时钟滴答、在 macOS 取 `proc_pidinfo` 的微秒启动时间。组 B 的进程环境里有 `CIMEDIC_OUTBOX_ID=<outbox_id>`，后代继承。
   - **恢复者按记录判定**（R45a ③）：有 `{worker,review}.pid` → 按下面的归属规则判定；**只有 `launcher.json`** → 一律「未确认」，直到同时确认两件事：启动器已不存在（按 `launcher_pid` 加 `launcher_start` 判定），并且带该 `CIMEDIC_OUTBOX_ID` 的进程扫描完整、结果为空（预留 1 s，让阻塞中的子进程在 EOF 后退出）；任一点读不到就保持未确认；两个文件都没有 → 启动器从未起来，按「从未放行」处理。
   - **归属判定**（R45；取代 v4 的「启动时刻 ≤ 组长退出时刻」规则）：一个进程属于该 TaskRun，当且仅当它的 pgid 等于记录的 pgid **并且**它的环境里有 `CIMEDIC_OUTBOX_ID=<id>`（Linux 读 `/proc/<pid>/environ`，macOS 用 `sysctl KERN_PROCARGS2` 读同用户进程的环境）。组长退出之后才产生的后代仍带着这个标记，照样属于本 TaskRun。只匹配 pgid、标记读不到、或无法区分同一时刻的 pgid 复用 → 一律**未确认**（`confirmed_gone: false`）：不发信号、不取证、不完成、不释放名额（`retry`，耗尽后 `worker_unconfirmed`）。
   - **组 A（启动器）的身份核验**（C4-DSP-07 ①、C4 X4b3-3 (a)）：只有同时满足四项才向 `-pgid_A` 发信号：`launcher_pid` 当前存在；其启动时间等于 `launcher_start`（亚秒精度）；其进程组等于 `pgid_A`；其命令行带 `--outbox <outbox_id>`。任一项不符或读不到 → 不发信号，结论「未确认」。启动器的环境里没有 `CIMEDIC_OUTBOX_ID`（只有组 B 的子进程才有），所以组 A 的标记是命令行；这一点超出 R45 的字面定义，见 Q-r4b3-01。
   - **停止循环**（C4 X4b3-3 (b)；停止执行器、恢复者、`cleanup` 共用；持有启动器且启动器仍在的 `start_worker` 执行器则经启动器停组 B，D-8）：① 读 `launcher.json` 与 `{worker,review}.pid`（测试暂停点 `stop.after_read_records`）；② 组 A 的启动器仍在且核验通过 → SIGKILL `-pgid_A`（启动器不持有需要清理的状态；阻塞中的子进程读到 EOF 后 `_exit`）；③ **重新读取记录**：出现 pid 记录 → 按上面的归属规则核验组 B 的环境标记，通过则 SIGTERM `-pgid_B` → 宽限（kill 路径 2 s，其余 5 s）→ SIGKILL；④ 标记扫描：环境含 `CIMEDIC_OUTBOX_ID=<id>` 或命令行含 `--outbox <id>` 的进程。重复 ①–④，直到三项同时成立：启动器不存在（pid 加 `launcher_start`）、组 B 中没有任何带标记的进程且没有 pgid = B 的进程、扫描完整且为空，才算 `confirmed_gone`（只有 `launcher.json` 时扫描预留 1 s，R45a ③）。**两组分开处理**（S8）：组 A 核验不过或读不到 → 不向组 A 发信号，但**照常**重读记录，并按组 B 自己的证据（pid 记录 + 环境标记）独立核验和停止组 B；组 B 核验不过 → 不向组 B 发信号，组 A 照常处理。只要有一组没确认消失、任一项读不到、或循环超过执行器的 15 s 上限，整体结论就是「未确认」（不写事件、名额保持占用），已确认的那一组照样停掉。每个信号都写生命周期 `signal` 行（`source: supervisor`）。
3. **失败**：启动器被 SIGKILL 而执行器仍在 → 管道断开 → 执行器按上面的归属判定回收 → `crashed`。`setsid` 出去的非 Node 后代：不在组 B、没有标记，无法发现——worktree 只运行登记过的仓库代码，fixture 与 mock 不这样做；写进 SAFETY.md。
4. **验证**：C6-TR-03b、TR-08a、TR-09a、TR-10a、TR-12a。

### D-4 先在快照上判定，通过后才写宿主 git 对象

1. **问题**：不能把被拒内容写进对象库；提交树必须等于受检快照。
2. **方案**：执行环境清空（组 B 为空）→ 遍历 `tree/`（`lstat`，不跟随链接；**任何新增或修改的符号链接都判越界**，不论指向哪里；非 UTF-8 文件按字节做密钥探测，`files[]` 中计 `added = removed = 0`，diff 用 `--binary`）→ `git hash-object`（不带 `-w`）→ 与 `git ls-tree -r <base>` 比较 → 判定 → 不通过：Completion 为 `[worker.exited, task.evidence{scope_ok:false, out_of_scope, result_commit:null, diff_artifact:null}]`，可以保留的产物只有已脱敏的 Worker 输出流 artifact，不写任何 git 对象或 diff artifact → 通过：`git hash-object -w` 写入快照文件、`git mktree` 按快照建树、提交得 `result_commit`，断言 `git ls-tree -r result_commit` 等于快照清单；无变化时 `result_commit = base`，`diff_artifact` 为空 diff。
3. **失败**：git 失败 → `dead{executor_failed}`。
4. **验证**：C6-TR-06、C6-INT-02a。

### D-5 审查：静态先行，测试文件取自 base，结论以锁文件的期望结果为准

1. **问题**（两份第 3 轮 C-2）：v3 的 SHALL 仍接受被测进程输出的、计划与身份都齐全的 TAP；没有定义如何证明测试真的运行过。
2. **方案**：
   - **阶段 1（宿主侧，不执行候选）**：`scope`、`tests_untouched`、`no_new_deps`、`no_ci_or_lockfile_change`、`no_secrets_in_diff`、`no_skip_only_or_deleted` 的静态部分（**整个** head 树中的 focus/skip 标记，不只新增行）。任一失败 → 不进入阶段 2，`fresh_clone_tests` 与动态部分标 `not run (static checks failed)`。
   - **阶段 2（worktree）**：base 树与 head 树都必须是登记树（`verifyWorkCopy` 以 `base` 或 `head` 角色之一通过，见 D-6）；head 副本中 `test_globs` 匹配的文件一律替换为 base 版本（R19）。base、head 两次运行都经唯一入口 `runTrustedCommand`（D-6、R44、R44a）：入口自己从可信清单解析 argv 并核对 `argv_sha256` → 建快照 → 两段式启动器 → 放行前复查与授权（D-1）→ **启动器**收到放行后、exec 之前对快照再调 `verifyWorkCopy`（权威复核）→ 以快照为 cwd exec。`review.started` 在第一次放行（base）之后追加。
   - **可信结果来源**：在 C6 中被执行的树全部是登记树，即本仓库里经过代码审查的 fixture 内容加 mock 补丁。锁文件生成器（C7a）在生成 `TRUSTED.lock` 时对每个登记树运行一次验收命令，记下**期望结果** `expected: {ids_sha256, all_ok}`：`ids_sha256` = 排序后的「测试身份 ‖ 状态」列表的 sha256（U-r4-1）。审查判定：
     - 本次 base、head 运行解析出的身份与状态列表，其哈希必须分别等于锁文件中这两棵树的 `ids_sha256`，否则 `fresh_clone_tests` 失败，`detail: "result_mismatch_with_lock"`（环境漂移，或输出被干扰）；
     - `fresh_clone_tests` 通过 ⇔ 上一条成立 **且** head 树的 `expected.all_ok = true` **且** base 收集到的每个身份都在 head 中为 `ok`；
     - `no_skip_only_or_deleted` 的动态部分：head 运行中 skip = 0、todo = 0，base 身份 ⊆ head 身份。
     伪造的输出要么与锁文件不符（被拒），要么恰好复现了锁文件里预先写好的结论——这时的结论与伪造无关。所以通过与否**不取决于**被测进程这一次说了什么，而取决于代码审查时就确定的期望结果，本次运行只证明环境能复现它。
   - 未登记树在 C6 中根本不执行（`sandbox_unavailable`）；它们的可信结果来源由 c6b 解决（存根已列为前置条件）。
3. **数据流**：结论事件 `review.passed` / `review.rejected{outcome}`：检查失败 → `checks_failed`；到截止 → `timeout`；kill → `cancelled`（R12）。审查进程是本仓库的可信代码，收到 kill 后**直接 SIGKILL**，在观察到 kill 后 ≤ 1 s 内消失（满足 R-C7-07 的 2 s）。
4. **失败**：kill 落在最后一次复查与放行之间：由于 ③④ 在同一同步代码块内，放行之后的下一次唤醒（≤ 250 ms）一定看到 kill 并 SIGKILL；领取在 base 与 head 之间被接管 → 原执行器放行前复查得 `not live`，结束启动器、不提交；新持有者 `recover` 见到授权文件或 `review.started` 或生命周期 `start` 记录 → 不重跑（INV-RR-4）。
5. **验证**：C6-REV-05、07、08、10。证明不了：锁文件本身是否正确——它由 C7a 生成、随代码审查。

### D-6 可信绑定与沙箱等级

1. **问题**：第 3 轮 N-I2/N-I3：large 第 2 步的 base 是第 1 步已接受的集成树；空改动时 head = base；C1 的 `verifyWorkCopy` 角色 `base` 只接受 `base_tree`，`head` 只接受 `trusted_trees`。另有 argv 不符时两个错误码。
2. **方案**：**一棵树可执行 ⇔ 它是该场景的 `base_tree` 或属于 `trusted_trees`**：C6 对要执行的树先以 `base` 角色、再以 `head` 角色调用 `verifyWorkCopy`，任一通过即可（因此第 2 步的 base、空改动的 head 都能通过，无需改 C1）；两者都不通过 → `sandbox_unavailable`。核对顺序：先解析 argv（未知 `command_id`、哈希不符）→ 再核对树（不是登记树）。**两类失败一律 `sandbox_unavailable`**（D0 Q-C6-D-07：`executor_failed` 会让 C3 当作崩溃重试，被篡改的验收命令不应重试；可信绑定失败即「无法在可用的隔离里安全运行」）。`runCommandInSandbox` 不走 outbox，返回 `{ok: false, code: "sandbox_unavailable", reason: argv_mismatch|unknown_command|tree_mismatch|container_not_implemented}`。
3. **快照交接**（R44、R44a、R44b）：凡在宿主上执行可信 fixture 命令的地方——审查的 base、head 运行和 `runCommandInSandbox`——都只经 `runTrustedCommand({lockEntry, manifestBytes, scenario, command_id, argv_sha256, role, srcDir, sandbox})`。入口**不接收原始 argv**：它自己从可信清单解析 argv，核对 `sha256(argv) = argv_sha256` 并按 `resolveTrustedTarget` 规则核对 `command_id`，不符就返回 `argv_mismatch`、0 次启动。然后**确认该 Goal 的全部 Task 进程都已消失**（生命周期记录器 + 按 `CIMEDIC_OUTBOX_ID` 的标记扫描；不能确认 → 不建快照，按 `retry` 处理，R44b ①）→ `snapshotWorkCopy(srcDir, lockEntry, scenario, role)`（C1 v6.2：不复制 `.git/`，拒绝符号链接，按复制后的实际内容算树哈希并核对，快照放在 `<data>/snapshots/<random>/`，路径从不告诉 Worker，**根目录和全部内容都只读**，0500/0400）→ 两段式启动器 → 放行 → 垫片（组 B 组长，pid 记录已落盘）**在 execve 紧前对快照调 `verifyWorkCopy`**（权威复核，见 D-1；执行器在放行前可以先查一次，只用于提前发现，不算数）→ 以快照为 cwd execve → 进程组 B 确认为空之后，**对快照再复核一次**（R44b ②）：不一致就丢弃这次运行的结果，处理同启动器复核失败。**两种拒绝分开**（S6）：**执行前拒绝**（垫片复核不一致）→ 不 exec，没有 `start`，实际执行 0 次；**执行后拒绝**（R44b ② 复核不一致）→ 已执行一次（`start` = 1），结果丢弃。两种都写生命周期 `{kind: refused, reason: snapshot_mismatch}`（执行后拒绝的这一行在 `start` 和组 B 为空的 `exit` 之后），原因一律固定为 `snapshot verification failed`，按调用方结束：审查 → `completeCommand(review.rejected{outcome: checks_failed})`，形状按 C1-CON-05 v6.1 的 snapshot-fail 行（`fresh_clone_tests = {ok: false, detail: "snapshot verification failed"}`，其余六项 `not run (checks_failed)`，`failed` 为七项），不重跑（已有意图，C2 V2 不能 `dead`）；`runCommandInSandbox` → `{ok: false, code: sandbox_unavailable, reason: snapshot_mismatch}`。准备阶段（`beginSpawn` 之前）发现的 argv 或树问题 → `dead{sandbox_unavailable}`。Worker 本身在可写工作区运行，不经此入口。剩下的「执行中改写、执行后又恢复」需要一个在「全部 Task 进程已消失」这一前提之外存活的同账号进程，这是已知限制，写进 SAFETY.md（R44b ③、X-06）。
4. **数据流**：`requiredSandbox` 由 C7a 在 shared-kernel 中交付（第 3 轮 N-I1 的合并环：C7a 的提交路径需要它，C6 又依赖 C7a；登记 U-r4-4），C6 在执行前用同一个函数复算，与 `goal.received.sandbox_kind` 不符或要求 `container` → `sandbox_unavailable`。
5. **失败**：任一核对失败 → 零进程。
6. **验证**：C6-SBX-01、02（含 [snapshot-tamper-e2e]）、03；C6-INT-02b；C6-REV-11a。

### D-7 退出原因的唯一分类表

| 情形（按先后判断，先命中者生效） | `reason` |
|---|---|
| 放行之前被拒（`beginSpawn` 拒绝、放行前复查见 kill/停止/终态/预算耗尽） | `cancelled` |
| 进程组确认为空之前，任何时刻观察到 kill | `killed` |
| 我方因墙钟停止（启动器墙钟、执行器本地截止、`stop_worker{reason: timeout}`），未观察到 kill | `timeout` |
| 我方因普通停止（`stop_worker{reason: stop}`、停止请求、Goal 终态），未观察到 kill | `killed` |
| L0 资源或输出超限 | `crashed`，`detail: "l0_<x>"`，之前有 `guard.escalated{terminate, resource_<x>}` |
| 启动器握手超时或 spawn 失败 | `crashed` |
| 自行退出，非零且没有任何输出 | `crashed` |
| 自行退出（其他情况，任何退出码） | `exited` |
| 被不是我方发出的信号结束 | `crashed` |

升级截止点：组 B 确认为空的那一刻。

### D-8 停止流程、kill 计时与生命周期记录器

1. **问题**：kill 3 s 预算（R17：每次 ≤ 3.5 s，≥ 20 次 p95 ≤ 3 s）；启动器已死时的串行路径（第 3 轮 I-10）。
2. **方案**：kill 事务入队 `stop_worker:<t>:kill` 并按门铃；停止通道领取（< 100 ms）；持有 Worker 的 `start_worker` 执行器在唤醒（门铃或 250 ms）时也会自行停止（停止通道失效时它是唯一路径，C4-DSP-07b）。启动器在：SIGTERM 组 B → 2 s → SIGKILL → 250 ms 内确认，合计 ≈ 2.4 s。启动器已死：扫描 + 归属判定 + 信号 + 确认 ≤ 700 ms + 2 s 宽限 ≈ 2.8 s。都在 3 s 内；单次上限 3.5 s。
3. **生命周期记录器**（R18、U8-11、R-C7-07；格式按 C8 U4-23，R45 ⑤）：按 Goal 写 `<CIMEDIC_DATA_DIR>/lifecycle/<goal_id>.jsonl`，每行 `{kind: notified|start|exec_failed|signal|exit|refused, role: worker|review|precheck, goal_id, task_id, outbox_id, pgid, argv（仅 start，已脱敏）, signal, source: supervisor|process, exit_code, monotonic_ms, wall_ts}`：**两种记录、两种用途**（S5，C7 依赖）：① **「已放行」= `kind: notified`**：组 B 的 pid 记录已落盘，启动器在写 go **之前**追加并 fsync 这一行；有它表示 go 可能已发出（不论是否实际 exec），没有它就一定没发出。**C7b 用「`notified` = 0」判断零启动。**② **「实际 exec」= `kind: start`**：已确认实际 exec，即组长复核通过、写了 `X`，随后状态管道因 execve 成功而关闭，且没有 `E`（D-1）；**「实际执行次数」= `kind: start` 的行数，C7-INT-02 按它计数**。总有 `start` ≤ `notified`；「已通知、没有 exec」表现为有 `notified`、没有 `start`（另有 `refused`、`exec_failed` 或只有 `exit`）；`exec_failed` = execve 报错（实际执行 0 次）；`signal` = 启动器或恢复者发出的每个信号（`source: supervisor`）；`exit` 两种：`source: process` 为组长退出，`source: supervisor` 为确认 B 已空；`refused` = 执行前复核不一致（垫片写 `M`，没有 `start`），或执行后复核不一致而丢弃结果（在 `start` 之后），`reason: snapshot_mismatch`（R44a、R44b）。启动器在写出 `start` 之前死掉时，日志可能缺这一行；防重跑看授权文件（D-1），不靠 `start`。`role: precheck`（R-C7r4b2-03）供 C7 local-ci 预检使用：这类行的 `goal_id`、`task_id`、`outbox_id` 可以为 null，文件名为 `<data>/lifecycle/precheck-<key|run-id>.jsonl`，其余字段与 `kind` 取值不变。`src/execution/index.ts` 导出只读的 `readLifecycle(goal_id, {task_id?})`。放行授权不在这里，而在授权文件里（D-1）。
   - **探针**（R18、U4-13）：任务探针 `<data>/probe/<task_id>.lock` 由启动器在放行前加非阻塞排他锁（失败即写 `<data>/probe/OVERLAP-<task_id>-<pid>` 并以 99 退出），B 继承该 fd，并设 `CIMEDIC_PROBE_LOCK_HELD=1`；mock 只在该变量未设置时才自己加锁。隔舱探针 `<data>/bulkhead/slot-<n>.lock`，重叠标记 `<data>/probe/OVERLAP-bulkhead`（C4 使用）。
4. **失败**：确认超时 → 再 SIGKILL 一次；仍不为空 → 不完成命令，`worker_unconfirmed`。
5. **验证**：C6-STOP-01、C6-TR-04、TR-12。

### D-9 从领取起算的截止时间

1. **问题**：执行与收尾必须落在执行硬截止内（C4-A9：`start_worker` 690 s、`run_review` 360 s）。
2. **方案**：`start_worker`：准备（导出、绑定核对、`beginSpawn`、启动器握手）≤ 60 s，超过且尚未登记意图 → `retry`，已登记 → 结束启动器、`crashed`；Worker 墙钟 600 s 由启动器自放行起计时；收尾 ≤ 30 s；执行器本地截止 = 领取 + 690 s − 30 s。`run_review`：阶段 1 ≤ 30 s，base ≤ 120 s，head ≤ 截止 − 已用 − 20 s；剩余时间不够跑 head 的最小时间（10 s）→ 不放行、`timeout`。
3. **数据流**：截止时间来自 `ClaimedCommand` 的领取时刻（数据库时钟）与 `hard_deadline_ms`。
4. **失败**：C4 执行硬截止到期（`ctx.signal`，U4-11）：`start_worker` SIGKILL 自己的进程组、确认后 `worker.exited{timeout, detail: "executor hard deadline"}`；`run_review` → `review.rejected{outcome: timeout}`，七项齐全、`fresh_clone_tests.detail = "executor hard deadline"`、未执行项 `not run (timeout)`（C6 本地截止的 detail 仍是 `review_timeout`）；`stop_worker` 不写事件。宿主被挂起期间的计时是残余风险。
5. **验证**：C6-TR-07a、C6-REV-07a。

### D-10 macOS `sandbox-exec` 作为 worktree 的写入边界（实测事实）

1. **问题**：worktree 与宿主同 UID。阶段 0 在本机实测（`phase0/REPORT.md`「开发启动与权限实测」）：各家 CLI 自带的路径规则都不可靠——Grok 的 Write 路径规则无效；agy 一被拒就整轮结束，并报 `SUCCESS`，只在 `denied_actions` 里留痕。而 macOS `sandbox-exec` 能把写入限制在工作区。
2. **方案**：在 macOS 上，启动器用 `sandbox-exec -p <策略字符串>` 启动 Worker 子进程（策略不写文件）：只放行 `tree/`、该 Worker 的临时目录、`<data>/probe/` 下本任务的锁文件；读与网络不限（`sandbox-exec` 只管写）。这是**纵深防御**：C6 的主边界仍是「只执行登记树」（D-6）和 L0（D-3），因为 `sandbox-exec` 已被 Apple 标为弃用、Linux 上不存在。真实 Worker 的隔离一律不依赖 CLI 的路径规则（c6b 存根已写明）。
3. **数据流**：`Sandbox.prepare()` 探测 `sandbox-exec` 是否可用并记入 TaskRun；`/readyz` 的 `sandbox` 检查报告 `write_confinement: seatbelt|none`。
4. **失败**：不可用 → `none`，照常运行（worktree 只运行登记过的代码），并记 warn。策略语法错误 → 启动器握手失败 → `crashed`。
5. **验证**：C6-TR-09c（macOS 上 mock 变体写 `tree/` 之外失败；非 macOS 该行标 `todo` 并在报告写明未运行）。

### D-11 公开入口、依赖倒置与执行器上下文（D0 Q-C6-D-05、06、13）

1. **问题**：C7a 先于 C6 合并却要调用沙箱判定；`execution` 若 import `intake.resetFixture` 会与 `intake → execution` 形成环（C1-ARCH `no-circular`）；执行器需要的 Goal 快照、Task 上下文、领取时刻、因果事件 id 不在 C4 `ClaimedCommand` 里。
2. **方案**：
   - `requiredSandbox({origin, workCopyVerified?}, flags) → SandboxKind`：同步纯函数，放在 shared-kernel，由 C7a 交付（U-r4-4）；`origin === "fixture" && (workCopyVerified ?? true) && !worker.real && !sandbox.container ? "worktree" : "container"`。
   - `src/execution/index.ts` 导出：`runTrustedCommand({lockEntry, manifestBytes, scenario, command_id, argv_sha256, role, srcDir, sandbox})`（R44、R44a 唯一入口，不接收原始 argv；C8 的独立复跑也调用它）、`preflightSandbox(kind, config) → {ok, reason?}`（`worktree`：`git` 可执行、启动器脚本存在、`TRUSTED.lock` 可读、数据目录可写；`container` 在 C6 恒为 `{ok: false, reason: "sandbox_unavailable"}`）、`runCommandInSandbox({sandbox, fixture, scenario, command_id, argv_sha256, work_dir, timeout_ms, signal?}) → {ok: true, exit_code, output_tail} | {ok: false, code, reason}`、`readLifecycle(goal_id, {task_id?})`、`WorkerRunnerFactory`、`SandboxFactory`、`createExecutionExecutors(deps)`；`src/review/index.ts` 导出 `createReviewExecutor(deps)`。
   - **依赖方向**：`src/execution/ports/fixture-source.ts` 定义 `FixtureSource.materializeBase(fixture, scenario) → {path, base_commit, base_tree, dispose}`，由 `src/main.ts` 把 `intake.resetFixture` 注入。mock Worker 的打补丁复用 C7a 经 `src/intake/index.ts` 公开入口导出的 `applyFixturePatches(dir, patchPaths) → [{step, diff, tree}]`（R51：`dir` 是不含 `.git` 的导出工作区；函数在 `dir` 之外建临时 `GIT_DIR`、禁用 hooks 与全局配置，先核对 `base_tree`，再按 `step-<k>.diff` 升序逐步应用并记树，结束后删除临时 `GIT_DIR`，`dir` 里不留 `.git`；与锁文件生成器同一函数、同一输入形态，所以 `trusted_trees` 逐字节一致）。**调用方式**（审计 R4b2-C3/4b2-C3）：mock 不在工作区上直接调用（第 2 步的工作区起点是集成树，不等于 `base_tree`，会被拒）；而是在工作区**之外**的私有临时目录里导出 base，调用 `applyFixturePatches(tmp, steps[1..k])`（k = 该 Task 的步骤序号：small 为全部步骤，large 的 `s<k>` 为前 k 步），先核对返回的 `trees[k-1]`（k = 1 时为 `base_tree`）等于工作区当前的树，再把 `tmp` 的内容整份写进工作区；`slow_progress` 对 k = 1、2、3 依次重复，每次都真实改变工作区的树；这是 `execution → intake` 的单向公开入口依赖；`intake` 不 import `execution`（R44 后 local-ci 用 C1 的函数自行实现），所以没有环（登记 U-r4b-3）。
   - **执行器需要的上下文**（向 C4 提出，U-r4-11）：`ClaimedCommand.claimed_at`（数据库时钟）、`enqueued_event_id`（C6 产出事件的 `causation_id`）；`ExecContext.getGoalSnapshot()`（`goal.received` 的 `target acceptance limits_snapshot flags_snapshot sandbox_kind worker_kind`）、`getTaskContext(task_id)`（该 Task 的 `task.created`、`start_worker` 命令状态、`outbox_id`、`spawn_intent_at`、`spawn_host`、是否已有 `worker.started`/`worker.exited`）；`run_review` 的 scope 判定按 `target_task_ids` 逐个取 `scope_globs`。
   - **幂等键**：`worker.started` = `<outbox_id>:worker.started`；`worker.output` = `<outbox_id>:worker.output:<line_no>`；`worker.progress` = `worker.progress:<outbox_id>:<sample_seq>`（R46）；`guard.escalated` = `<outbox_id>:guard:<detector>`；`worker.exited` = `<start_worker outbox_id>:worker.exited`；`task.evidence` = `<outbox_id>:task.evidence`；`review.started` = `<outbox_id>:review.started`；审查结论 = `<run_review outbox_id>:review.result`；R40 的特例中由停止命令补写的 `review.rejected`，`outbox_id` 填**原 `run_review`** 的 id、幂等键同为 `<run_review outbox_id>:review.result`，授权凭当前 `stop_worker` 的领取（R40a）。
   - **测试支持**：C6 内部的暂停点（`worker.after_started`、`review.after_started`、`review.after_base_run`，以及 C4 X4b3-3 (c) 要求的 `stop.after_read_records` = 停止循环读完记录、尚未发任何信号，`launcher.after_pid_record` = 启动器已 fsync 组 B 的 pid 记录、尚未写 go；以及 `shim.after_go` = 垫片已读到 go、尚未复核；三个都在权威复核之前，复核与 execve 之间没有暂停点）用与 C4-FAULT-01 相同的机制（阻塞到 `<CIMEDIC_TEST_PAUSE_DIR>/<point>.release` 出现，至多 60 s，只在 `NODE_ENV=test`）；启动器从测试装配继承这两个变量，并在 fork 子进程前把它们从子进程环境里删掉；`disp.after_os_spawn` 现已是 C4 的暂停点（C4 X4b3-3 (d)），C6-TR-02b、TR-08a [launcher-only-stop]、REV-07c [a] 用它；这些暂停点经 `src/execution/testing.ts`、`src/review/testing.ts` 暴露给测试装配（不扩 C4 的封闭注入点名单）；长时场景用 `CIMEDIC_TEST_TIME_SCALE` 缩放墙钟、进展检查间隔与测试窗口，**kill 宽限与 M5 计时不缩放**。
3. **失败**：`getTaskContext` 读失败 → 准备阶段 `retry`（尚无意图）。
4. **验证**：C6-FAC、C6-REV-11、C6-TR-12b；C1 的 arch 规则（`no-circular`、`adapter-only-via-factory`）。

## 6. 进展信号（设计稿 §11.1 L2，供 C3 `detectRunaway` 使用）

C6 不判断「有没有进展」，只提供信号（register-updates-c6 U2、U4）：
- 「活着」：`worker.output` 的到达时刻；mock `hang` 每 10 s 一行心跳。只说明活着，不算进展。
- 「工具调用签名」：结构化工具调用行的格式为单行 JSON `{"type":"tool_call","tool":<string>,"input":<json>}`；防腐层先对 `input` 递归脱敏，再按 C1-CON-05 计算 `tool_signature = sha256hex(utf8(tool ‖ "\n" ‖ JCS(input)))`，写在该 `worker.output` 上（C3 的 `repeat_tool_signature` 用；先脱敏是为了不让密钥原文的哈希落进事件，D0 Q-C6-D-02）；固定向量见 C6-OUT-01a 的 e 行。
- 「进展」：执行器每 30 s（测试装配可用 `CIMEDIC_TEST_PROGRESS_INTERVAL_S` 调到 5 s，只在 `NODE_ENV=test` 生效，C8 U4-6）计算一次 `tree/` 的树哈希（不写对象），**只在与该 `outbox_id` 上一条 `worker.progress` 的 `tree_hash` 不同时**追加 `worker.progress{task_id, outbox_id, sample_seq, tree_hash, changed_files}`；`sample_seq` = 该 `outbox_id` 已有条数 + 1，幂等键 `worker.progress:<outbox_id>:<sample_seq>`（R46，取代 D-11 里旧的 `<outbox_id>:worker.progress:<n>`）。同一次观测的重试用同一 `sample_seq`（duplicate）；A→B→A 三次变化各追加一条。测试变绿只能由审查得出，运行中的「测试变绿」不从 Worker 输出推断（输出不可信）。
- mock `slow_progress`：每 2 s 一行不同日志，分 3 次应用补丁（每次树哈希都变，产生 `worker.progress`），约 30 s 后退出 0（PRD-S15c 的 Worker 侧）。
- 反例约束：C6 自身**从不**因为「没有进展」杀 Worker，只按 L0（墙钟、资源）停止；「长时间测试但一直有输出」在 C6 层面强杀次数为 0（C6-TR-11c）。是否因无进展停止由 C3/C4 的守卫决定。

## 7. 场景对照

### 7.1 v2（105 个）→ v3（54 个）

v3 的对照表在 `reports/planner-response-r3-20261127-0216.md`；本节只更正两处（第 3 轮 Minor）：旧 `CC-01..07` 共 **15** 个（不是 16 个），移到 c6b；其中 `CC-01d`（Codex 启动拒绝）保留在 C6，由 `C6-FAC-01a` 的 f 行承担。

### 7.2 v3 → v4：第 3 轮指出「压缩时遗漏」的断言（N-I6 / N-I7）现在的位置

| 遗漏的断言 | v4 位置 |
|---|---|
| 旧 TR-03d：已有 `worker.exited` 时重领只完成命令 | C6-TR-03a 的 f 行 |
| 旧 TR-07b：停止通道失效时只靠持有者轮询停止 | C6-TR-07b 的 c 行 |
| 旧 INT-03b：崩溃后保留提示、恢复后清理 | C6-INT-03b |
| 旧 REV-07c：崩溃后 kill、再领取 | C6-REV-08a 的 d 行 |
| 旧 REV-04：`vendor/**` 等通用路径规则 | C6-REV-02b 的 e 行 |
| 旧 REV-05 的动态身份缺失 | C6-REV-05a 的 f 行 |

v4b2 场景数仍为 59：R44a、R45a 的验收都作为已有表的新行（C6-SBX-02a h [argv-mismatch]、C6-TR-03b h [pre-record-crash]、i [launcher-only-unreadable]），场景名不变。v4b 场景数 59（≤ 60）：在 v4 基础上新增 C6-TR-11d（R46 的 [a-b-a]、[retry-same]）；其余 r4b 验收都作为已有表驱动场景的新行，场景名不变。v4 场景数 58：新增 5 个——C6-TR-10b（PRD-S15e 执行器侧）、C6-TR-12b（记录器记录每个信号）、C6-INT-03b、C6-REV-05b（锁文件期望结果）、C6-TR-09c（`sandbox-exec` 写入边界）；合并 1 个——旧 REV-08a/08b 并入新 REV-08a 的表。

v4b3 场景数仍为 59，没有改名、没有新增场景；新验收都是已有表的新行：C6-SBX-02a i [tamper-during-run]、j [snapshot-precondition]；C6-TR-03b j [launcher-pid-reuse]；C6-TR-08a j [launcher-only-stop]、k [handover]、l [launcher-identity-mismatch]；C6-MOCK-01a 的 [step2-integrated] 行；C6-TR-09b 增加字节先到的一次运行。C6-TR-02b 改为 C4 已列入暂停点的 `disp.after_os_spawn`，并与 C4-DSP-05a 行 13 对齐。

## 待裁决（QUESTION）

- **Q-r4b3-01（R45 与 C4 X4b3-3）**：R45 把归属定义为「pgid 相同 **且环境里有** `CIMEDIC_OUTBOX_ID`」。启动器（组 A）的环境里没有这个变量，C4 X4b3-3 改用「pid 存在 + 启动时间等于 `launcher_start` + 进程组等于 `pgid_A` + 命令行带 `--outbox <id>`」作为组 A 的身份。R45a ③ 只说只有 `launcher.json` 时要「等到启动器已不存在」，没有授权向组 A 发信号。本版**暂按 C4 的规则实现**（D-3 停止循环；TR-02b、TR-03b j、TR-08a j/k/l）。请裁决：组 A 的命令行标记是否算 R45 的归属证据？若不算，组 A 只能等待、不能发信号，上述行要改成「等启动器在管道断开后自行退出」，TR-08a j 在执行器仍持有父管道时将无法在 3 s 内完成。

seam 版（H-18）场景数仍为 59，没有改名；新增表格行：C6-SBX-02a k [kill-before-exec]、g 行第二次运行（`shim.after_go` 时改写）；C6-TR-08a m [group-a-unverifiable-b-verified]；TR-12b 的 `exec_failed` 运行。生命周期 `kind` 新增 `notified`、`exec_failed`，`start` 的含义收窄为「已确认实际 exec」。
