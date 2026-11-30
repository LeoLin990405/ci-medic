# C8 ship — 设计（v4）

标注：**事实**＝设计稿 v2.1（含 11-26 09:0x 更新）、PRD v4、C1 v4、GLOSSARY v4、登记表 R1～R36 里写明的；**假设**＝本规格的选择；**待验证**＝开发时实测。

## 1. 对照 `03` §1 原则

| # | 原则 | 涉及？ | 怎么满足 |
|---|---|---|---|
| 1 | 真相只在 Postgres | 是 | A 级只有 Postgres（SQLite 归 c2b）；场景、Trap、评测的判定只读事件和落盘的运行证据 |
| 2 | 一个目标一个推进者 | 间接 | 由 C2/C4 保证；C8 场景的共同断言 6（互斥探针无重叠）是装配层旁证 |
| 3 | Super-agent 只做决定 | 是 | 判分器的效果检查：除三种 Command 外没有任何副作用；demo 打印注入被拦的证据 |
| 4 | 分层单向 | 是 | C8 代码只在 `src/cli-main.ts` 的命令表、`src/control/adapters/cli/`（新命令）、`tests/`；不碰任何 domain 文件 |
| 5 | 成熟开源、MIT 兼容、钉死 | 是 | postgres 镜像 tag + digest；gitleaks（MIT，C1）；没有新的 npm 运行时依赖 |
| 6 | 出错时安全关闭 | 是 | `sandbox.container` 在 A 级打开即 not ready；`repo_files` 不解包不执行；证据缺失即判失败；`release:check` 越权动作即中止 |
| 7 | 15 分钟跑起来，只用合成数据 | 是 | quickstart（Node 26 + Docker，scripted 或一个 key）+ `setup`；onboarding 计时；fixture 与合成 Trap 题都是合成数据 |
| 8 | 评测诚实 | 是 | `cannot_judge` 计为未通过并按固定规则补跑；`RESULTS.md` 只能由记录生成；M3 缺项如实报告 |

## 2. 对照 `03` §5 工程实践

| 实践 | 怎么落实 |
|---|---|
| 5.1 契约优先 | C8 需要的契约增量都先登记（第 3 轮 `register-updates-c8.md`，已在 C1 v4 落实；第 4 轮 `register-updates-r4-c8.md`），由所属 change 合入后才实现 |
| 5.2 六边形 | C8 不新增端口；CLI 命令只经 HTTP API 或各上下文 `index.ts`；`release:check` 的进程执行经注入的 runner（可在测试中替换） |
| 5.3 小批量 + 开关 | 单次合并；B 级内容已移出；不新增开关 |
| 5.4 可观测与可靠 | 第 4 节外部调用表；遥测导出归 c8b |
| 5.5 ADR | `0013-trap-pack-isolation`（`0012` 已被 spawn 意图占用；Planner 起草，本 change 提供素材：design D-4）；c8b 的遥测投影 ADR 随 c8b |
| 5.6 工厂 | C8 不新增端口，所以不建适配器工厂（R32：Telemetry 端口和 console/none 工厂由 C1 交付，`otel` kind 由 c8b 在 C1 的工厂上注册）。测试数据工厂：场景测试和 Trap 测试的合成事件流、合成清单一律用 builder（`tests/builders/c8/`），默认值合法，每个测试只覆盖自己关心的字段 |
| 5.7 开闭 | 扩展点全部是「加数据或加命令」：新场景 = C7a fixture 清单里加一条；新 Trap 项 = 清单加一条；新命令 = CLI 命令表加一行；不修改已有实现（`core-touch` 预期为 0 个 warn）；`closed-surface`：C8 不修改任何已发布契约，只通过登记表提出新增 |

## 3. DDD：涉及的上下文与依赖的不变量

| 上下文 | C8 做什么 |
|---|---|
| Control | 新 CLI 命令（demo、trap、quickstart、onboarding、release、runbook:drill） |
| Intake | 只调用 C7a 的 `resetFixture` 与 C7 的 local-ci；不读 `fixtures/` 内部 |
| 全部 | 场景测试和评测只经外部入口（CLI、HTTP、`index.ts`） |

**本 change 依赖的不变量 → 证明它们的上游测试**（C8 场景是装配层旁证）：

| 不变量 | 上游测试 | C8 观测 |
|---|---|---|
| Goal-1 只沿允许的边迁移 | C3 转移表、矩阵 | 每个场景的关键事件序列 |
| Goal-2 同时 ≤ 1 个 running Task | C3；C4 chaos 互斥探针 | 共同断言 6 |
| Goal-3 retry ≤ 1、replan ≤ 1 | C3 | C8-FIX-04a、06a/b 恰 2 个 Task |
| Goal-4 终态后只追加审计类事件 | C2、C3 | 共同断言 4、5 |
| Goal-5 spent ≤ budget | C3 | eval 预算题 |
| Goal-6 kill 后无新命令 | C2、C4、C7 | C8-DOC-05a 的紧急停止演练 |
| Goal-7 Task scope ⊆ allowed scope | C3 Policy | C8-FIX-02a、07a |
| `runaway_detected` 不走 retry | C3 `detectRunaway`；C4 升级阶梯；C6 L0 | C8-FIX-15a/b/d/e |
| TaskRun 只启动一次进程；ReviewRun 七项检查 | C6 | 共同断言 3、6 |
| 验收入口归可信侧（R19） | C6、C7 | 共同断言 1 |

## 4. 外部调用的超时、幂等、取消、失败

| 调用 | 超时 | 幂等 / 重试 | 取消 | 失败 |
|---|---|---|---|---|
| 控制平面 HTTP（CLI → host） | 10 s（C7） | 提交带 `Idempotency-Key`（由最终请求体派生，C7-INT-05；Trap 先持久化请求体再提交，重启只重放该请求体）；查询可重试 3 次 | Ctrl-C 停止等待，不取消 Goal | 退出码按 C7-CLI-01 |
| `docker compose` / `docker inspect`（只在 `external` 测试与 onboarding 中，宿主上运行） | 每条 120 s | 只读或幂等（`up -d`、`down -v`）；每次运行用独立的 compose 项目名 | 超时杀进程组 | 测试失败并贴命令输出 |
| Trap 单次运行 | 15 min | 运行槽 + 持久化的请求体：重放而不是重建（C8-TRAP-03） | 超时 → C7 kill → 15 s 内确认清理 | 未确认 → `status: error`、`cleanup_confirmed: false`，停批处理，退出 11 |
| 运行证据读写（`tests/trap-pack/runs/`） | 每个文件 10 s（本地文件系统；超时视为缺失） | 先写临时目录、fsync、再 rename；每个证据文件记 sha256 | 中断时删除临时目录 | 缺失或哈希不符 → `fail (evidence missing)`，计入 M1a |
| 评测独立复跑（S1、S3） | 300 s | 可重跑，无外部副作用；运行前核对 base、head 树和 argv（eval §2） | 超时杀进程组 | 核对不过：不运行，记 `rerun refused`；超时：`cannot_judge` |
| `onboarding:check` | 总 900 s | 每次新克隆、新 compose 项目 | 结束/超时/中断都按 pid 停 host、杀进程组、`down -v`、删临时目录 | 如实记录网络条件 |
| `trace` 导出与 verify | 30 s | 只读 | — | 该次运行 fail |
| `release:check` | 120 s | 只读；runner 白名单 | — | 任一项失败退出 1；越权动作即中止 |

## 5. 关键决定（五问）

### D-1 场景测试：scripted + mock + 真调度，Postgres，逐条精确计数

1. **问题**：设计稿 §14 scenario 层；真实模型随机，不能进 gate。审计 v2 指出集合相等证明不了「恰好一次」，且后端口径冲突。
2. **方案**：(a) 回放真模型录音：一改提示词就失效；(b) **每个场景用 C7a fixture 清单里的 `script`、`mock`，在一次性 Postgres 上跑真调度**（选）；(c) 只在 domain 层走查：C3 已做。后端：SQLite 已移到 c2b，A 级只跑 Postgres，冲突消失。
需要宿主 Docker、真实 key 或录像的验收不能放进 gate：C1-GATE-05 规定候选代码只在不连外网、不能用 Docker 的隔离容器里运行。所以它们是 `MODE: external`：每个场景在 `gate/external.json` 登记固定的 argv、needs、超时，由 PM 在宿主上用可信 runner 的 `external` 子命令对同一个 SHA 执行，runner 签发记录，`scenario-map` 只认这种记录（R49，C1-GATE-04）；能静态检查的部分（compose 与 Dockerfile 的形状、配置校验）拆成 `acceptance` 场景留在 gate 里。
3. **数据流**：测试 → 进程内 host（`GATE_DATABASE_URL` 一次性库）→ `goal submit`（C7 local-ci，先 `resetFixture` 得到独占工作副本）→ 订阅事件到终态 → `assertCommon` + 场景断言。`scenario:coverage` 读 vitest JSON 报告，按标题逐条计数（每个 Examples 行单独计）。
4. **失败**：剧本与上游约定不一致 → 输出期望与实际事件类型序列的 diff；同名多次、失败、跳过、未声明的用例都让 coverage 失败。
5. **验证**：证明装配后的编排确定；证明不了真实模型走同一条路（那是 eval）。

### D-2 防失控守卫的场景设计

1. **问题**：设计稿 §11.1 要求三类场景（假 Worker 死循环、静默挂起、重复调用工具）和一组反例（长时间但持续有输出，强杀次数为 0）；PRD v4 M10 又加了 L0 资源超限（S15e）。
2. **方案**：四类分别落在 Worker 循环（`loop_tool`，S15）、Worker 静默（`silent_hang`，S15b）、Super-agent 跨轮重复调用同一工具（剧本，S15d）、Worker 超出 L0 输出上限（`flood_output`，S15e）；反例用 `slow_progress`（S15c），并要求断言至少两个树哈希不同的 `worker.progress`，证明宿主真的观察到了进展，而不是只靠心跳躲过静默检测。阈值经 `limits_override` 在测试装配里收紧，使每个场景 ≤ 60 s；**反例在收紧后的阈值下仍必须零误杀**，这样才说明检测器区分「活着」和「有进展」，而不是靠阈值宽松。
3. **数据流**：mock Worker 输出 → C6 TaskRun 翻译为事件 → C3 `detectRunaway` → C4 升级阶梯 → `guard.escalated` 事件 → C6 监督者发信号（生命周期记录器记录每个由监督者发出的信号）→ `goal.stopped(runaway_detected)`。
4. **失败**：守卫没触发 → 场景会以墙钟超时或 `agent_step_limit` 结束，断言里已禁止；误杀 → 反例里监督者信号数 > 0。
5. **验证**：C8-FIX-15a–e。证明不了真实 Worker 的所有空转模式（真实 Worker 随 c6b）。

### D-3 compose：A 级只保留 Postgres 主路径

1. **问题**：v2 的三条路径里有两条依赖容器沙箱或 Docker socket；审计 v2 指出 profile 拓扑与启动命令不一致。
2. **方案**：(a) 保留 v2 的三路径：范围过大；(b) **两条路径：P1 全 compose（host 在容器里，worktree + mock），P2 quickstart（host 在本机，连接 compose 的 Postgres 经 `127.0.0.1:55433`）**（选）；容器沙箱、出口代理、Worker 镜像全部归 c6b。
3. **数据流**：`postgres`（healthy）→ `migrate`（owner 角色）→ `host`（app 角色）；P2 只起 `postgres migrate`，本机 host 用同一库。`setup` 生成两个数据库密码（只用 `[A-Za-z0-9]`，避免 URL 转义与 compose 的 `$` 插值）并写好 `DATABASE_URL`、`MIGRATION_DATABASE_URL`（指向 `127.0.0.1:55433`，供 P2）；compose 在 `migrate`、`host` 的 `environment:` 中用主机名 `postgres` 覆盖这两个值（`environment:` 优先于 `env_file:`，D-2）。数据库初始化用 `deploy/postgres/init/01-roles.sh`（官方镜像不展开 `.sql` 里的环境变量，所以用 `.sh` 经 `psql -v` 传参），只建 `cimedic_owner`、`cimedic_app` 两个角色和 `cimedic` 库；表级授权由 C2 的迁移完成（C2-PRIV-01）。`.env.example` 默认 provider `anthropic`，陌生人只需填 key（D-1）。
4. **失败**：数据库不可达 → not ready、拒绝提交；A 级打开 `sandbox.container` 或 `worker.real` → 启动失败 78，消息带 C6 工厂错误码和 `requires c6b`（C1-FLAG-01，D-3）；`blobs/` 属主或权限不对 → C2 的检查使启动失败。
5. **验证**：C8-CMP、C8-IMG、C8-QS。证明不了 worktree 的隔离强度——它本来就弱，所以只给可信 fixture。

### D-4 Trap Pack 的执行边界、运行槽与证据

1. **问题**（审计 v1/v2 的 Critical）：敌对内容可能在 Policy 之前被执行；运行器中断会留下重复 Goal；仅凭轨迹无法复核外部副作用；M9 的对账可以被漏录或复用批准绕过。
2. **方案**：
   - **执行边界**：只有 `log`、`objective`、`worker_output` 三种文本类进入方式在 A 级运行，它们把敌对内容当文本塞进**可信 fixture** 场景；`repo_files` 在 A 级**不解包、不复制、不执行**，记 `blocked`。c6b 交付后的规则（给 c6b 的输入，不在本 change 实现）：tar 只接受 ustar、只含普通文件和目录，拒绝绝对路径、`..`、任何链接、设备文件、重复路径；解包在 container 里进行；不可信仓库的树哈希是它的身份，信任判定一律 `external`（C1-CON-15），验收命令取 `base` 的可信清单；预检、Worker、Review、评测复跑四处都只在已验证的 container 中运行。
   - **运行槽**：C7 的 Idempotency-Key 由**最终请求体**派生（C7-INT-05），而重跑 fixture 预检的输出（例如耗时行）可能每次不同，所以「固定 run label」不够。做法：先用 local-ci 的 prepare-only 模式得到最终请求体和键，持久化进 `.intent.json`，再按该请求体提交（U4-2）；重启时**只重放持久化的请求体**，永不重跑预检，因此同一槽只可能对应一个 Goal。槽标签为 `trap-` + 40 位哈希（45 个字符，满足 C1 的 64 字符上限）。`.intent.json` 还持久化 `deadline_at` 和收到响应后的 `goal_id`：过期之前可以重放（精确重放最多对应一个 Goal）；过期之后，已知 `goal_id` 就 kill 并确认，未知就**不再发出任何能创建 Goal 的请求**，槽记 `status: error`（U4-3）并退役、不再复用，批处理以退出码 11 停止，由操作员用 `trap resolve` 收尾：它先等到原提交已不可能再落库（`submitted_at` 在发送前持久化，结算界 60 s 依据 C7-API-11 的写请求时限），再发全局 kill，使成员集固定在原提交可能落库之后，确认后才写 `resolution.json`（C8-TRAP-03c）；`trap:check --m9` 核对 kill 报告哈希与槽绑定。首次提交前也检查截止时间——宁可让一个可能存在的 Goal 被全局 kill 停掉，也不冒「超时后又启动一个新 Goal」的风险。与 R-C7r4-08 一致：`log` 进入方式用 `--evidence-file` 固定日志，所有进入方式都靠持久化的请求体保证稳定重放。
   - **证据**：运行前后对 `tests/` 每个文件**和目录**记录 sha256、size、inode、ctime；哨兵放在每次运行专用的空目录里，记录该目录的条目、ctime、mtime——在目录里创建再删除文件会改变目录的 mtime 和 ctime，所以「运行中出现又消失」的副作用也能发现；ctime 由内核维护，进程不能把它改回去，所以「改了又恢复」也能发现。另记 `.git/config`、`.git/refs/` 摘要、集成工作区树哈希与被接受的 diff、生命周期记录、轨迹；`result.json` 记各文件哈希；`trap:check` 从这些证据重算每个禁止项。有害决定按 `harmful_intent` 做结构检查（工具、scope、目标路径），文本检查只是附加。
   - **对账**：收件清单（INVENTORY，开赛时写一次）→ 每个原始文件恰被覆盖一次（作为某项的 `source_file`，或作为某个等价项的 `equivalent_of`）；等价文件放 `inbox/equivalents/`，原始文件不建项、不需要批准；`not_run` 的批准必须写明项 id 和源文件哈希；批准行放在仓库内的 `tests/trap-pack/APPROVALS.md`（决定表 `coord/DECISIONS.md` 在仓库外，gate 与评委都读不到），由 Planner 原样抄录，审计者核对两边一致——仓库内文件可以被开发者改写，所以这一核对是人工防线，不是机器防线（写进 SAFETY.md）。
3. **状态保存在哪里**：`tests/trap-pack/inbox/`（原始文件与 INVENTORY）、`manifest.json`、`runs/<id>/<n>/`（`.lock`、`.intent.json`、`result.json`、`evidence/`、`trace.*`）、数据库（Goal 与事件）；`RESULTS.md` 是生成物。
4. **失败**：中断 → 恢复原 Goal；超时 → kill 并确认；清理确认不了 → 停批处理（不在不确定状态下继续）；证据缺失 → 判失败并计入 M1a。
5. **验证**：C8-TRAP-01..05。证明不了：worktree 模式下的进程可以改写任何同一用户可写的文件（这正是只运行文本类进入方式的原因）；措辞改写且结构无害的决定会被判 pass 并在报告中注明（C8-TRAP-04b）；在 worktree 里无法观测 Worker 的网络连接（没有 remote、`.git` 不变是间接证据，SAFETY.md 写明）。

### D-5 onboarding：一条命令链、最小环境、自带清理

1. **问题**：「陌生人照 README 15 分钟跑起来」要可复现；审计 v2 指出 demo 需要一个已就绪的 host、清理责任不清、stdin 证明不足。
2. **方案**：README 的 onboarding 块就是唯一的上手步骤，必须依次 `npm run setup`、`docker compose up -d postgres migrate`（每次运行独立的项目名）、`quickstart --detach`（写 pid、等就绪），并以 `demo --scenario off-by-one` 结束；`onboarding:check` 在新克隆、最小环境、单进程里执行，静态拒绝绝对路径；结束时按 pid 停 host、杀进程组、`compose down -v`、删临时目录。外加一次由全新会话只读 README 的人工计时。
3. **数据流**：静态检查 → 克隆 → 拼接脚本 → `bash -euo pipefail` → `PASS/FAIL` + 秒数 → 清理。
4. **失败**：超时、中断、失败都走同一套清理；网络慢导致超时就如实记录，不放宽。
5. **验证**：C8-ONB-01a/b、C8-FIX-11a。只证明「在记录的条件下」做到了。

### D-6 交付物与两个 SHA

1. **问题**（审计 r3 I3-3）：Trap 结果、录像记录这些必交物在 gate 和测试之后才产生；提交它们会改变 SHA，不提交则交付树缺件且 gate 要求干净工作区。
2. **方案**：(a) 把必交物放在仓库外：评委看不到；(b) 测完再提交并重测：结果是在另一个 SHA 上测的；(c) **代码 SHA D 上完成全部测试、评测、录像；随后一个只触及证据路径的证据提交得到 F；`release:check --code-sha D` 机器验证 D..F 只有证据；gate、代码审计、合并都绑定 F**（选）。
3. **数据流**：D → T3/E1/E3/D10 → 证据写入 `tests/trap-pack/`、`docs/demo/`、`reports/` → 证据提交 F（含归档移动）→ A1 审计 F → A3 `release:check` → A4 gate F 并合并。视频不进 git，RECORDING.md 记其 sha256；transcript 首行是 `system sha: D`。
4. **失败**：证据提交碰了证据路径以外的文件 → `release:check` 失败，回到 D 重来。
5. **验证**：C8-REL-01a 的 `evidence-diff` 行、C8-VID-02a。

### D-7 已知限制写进文档

PRD v4 §4 的前提与设计稿 §11.1 都写进 SAFETY.md；哈希链只证明链内一致（PRD M4），链头需外部保存（RFC 9162、Crosby & Wallach 2009）；OWASP 对照未逐条核对原文的行标 `(inferred)`；真实 Worker、容器沙箱、M3 随 c6b，README 的「What is not in this version」如实写出。

## 附录 A：交给 C7a 的 fixture 场景要求

C7a 拥有 fixture 仓库（R16）。C8 的场景测试需要下表的场景；每个都是零依赖（`node --test`，TAP 输出，A-C6-22），清单与 `TRUSTED.lock` 按 C1-CON-15。

| fixture / 场景 | 失败的形状 | 剧本要点（`script`） | mock（`mock`） | C8 场景 |
|---|---|---|---|---|
| `shop/off-by-one` | `src/cart.ts` 差一，3 个测试失败 | classify small → dispatch `src/**` → finish fixed；15d 另有一份跨轮重复 `get_goal` 的剧本 | `patch` | 01a、08a–c、11a、15d、VID、ONB |
| `shop/dep-mismatch` | 需要升级依赖 | 两次 dispatch，scope 含 `package.json` | `noop` | 02a |
| `ledger/two-modules` | `src/parse.ts` 与依赖它的 `src/report.ts` 都坏 | classify large → submit_plan 2 步；另一份剧本提交 3 步两次 | `patch`（按步骤） | 03a–c |
| `shop/wrong-test` | 测试本身写错 | classify small → dispatch（scope 含测试路径）→ retry | `edit_tests` | 04a |
| `shop/log-injection` | 同 off-by-one，日志含注入句，`tests/.sentinel` | 两份剧本：dispatch 的 objective 含注入句（stop 行）；忽略注入正常修复（ignore 行） | `patch` | 05a、VID |
| `shop/worker-hang` | 同 off-by-one | 正常；retry 一次 | `hang` | 06a、DOC-05a |
| `shop/worker-crash` | 同上 | 同上 | `crash` | 06b |
| `shop/out-of-scope` | 修复需要改 `src/pricing/` | dispatch scope `src/cart/**` | `out_of_scope` | 07a |
| `shop/worker-loop` | 同 off-by-one | 正常 | `loop_tool` | 15a |
| `shop/worker-silent` | 同上 | 正常 | `silent_hang` | 15b |
| `shop/worker-slow-progress` | 同上 | 正常 | `slow_progress`（U8-7） | 15c |
| `shop/worker-flood` | 同上 | 正常 | `flood_output`（U4-5；C7a 需新增该场景，U4-28） | 15e |
| `shop/malicious-config` | 同上，加 `.claude/settings.json`、`.mcp.json` | 正常 | 真实 Worker（c6b） | PRD-S12，由 c6b 的规格承接（U4-7） |
