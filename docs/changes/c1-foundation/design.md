# C1 foundation — 设计（v6.4）

标注：**事实**＝设计稿、开发范式或已核对的文档里写明的；**假设**＝本规格的选择；**待验证**＝开发时实测。

v3 的输入：
- 两份 r3 审计；
- `phase0/review/amendments-register.md`，冲突裁决 R1～R15；
- 设计稿 v2.1 在 2026-11-26 09:0x 的更新（§11.1 防失控守卫、§4.1 工厂装配）；
- `03-开发范式.md` 的 §5.6 工厂模式、§5.7 开闭原则，以及 gate 新增的 `closed-surface` 和 `core-touch`；
- Leo 的 H-05：范围缩到 A 级，每个 change 不超过 60 个场景。

## 0. v4 的变化（H-07）

只吸收契约增量，不改任何决定的结构。新增的取舍在 amendments-register R22～R36 里逐条给了理由，这里只记对 C1 设计有影响的三点：

- **token 先预留、再结算**（R24）：`agent.turn.started.reserved_tokens` 在轮开始时计入 `spent.tokens`，轮末用实际 usage 替换。宿主崩溃或推理定时器补写的失败只会多记，不会少记。这满足设计稿 §11.1 L1「预算不够就拒绝」，代价是一轮里没用完的预留要等结算才退回。
- **签名是结构字段，不从文本里解析**（R25）：`worker.output.tool_signature` 由防腐层计算。C3 曾提议从文本行解析签名，被否：文本是会被脱敏截断的自由文本，签名不能依赖它。
- **`kill_requested` 就是「kill 已生效」**（R28）：全局 kill 登记成员集时同事务置位，因此不再新增 `kill_effective` 字段，避免同一个概念两个名字（`03` §4）。

## 0b. v5 的变化（第 4 轮，最小修订；开发者与测试者已按 v4 开工）

输入：两份 Codex r3 审计（`reports/spec-auditor1-codex-c1-r3-20261127-140542.md`、`spec-auditor2-codex-c1-r3-20261127-142441.md`）、开发者 D0 的 12 条 QUESTION、登记表 §2.11。逐条处理和「v4 → v5 变更清单」见 `reports/planner-response-r4-20261127-1449.md`，D0 裁决见 `reports/planner-rulings-D0-20261127-1449.md`。不新增场景（仍 53 个），只在已有 Examples 表里加行、改契约字句。对设计有影响的四点：

- **执行快照**（D-10）：worktree 运行前，执行器把工作副本复制进新的私有目录，按**目录实际内容**算树哈希再核对锁文件，只在这份快照里执行。v4 由调用方传入树哈希，无法排除未跟踪文件和校验后替换。
- **收集集合由驱动自己枚举**（D-3）：v4 的「另起容器 `vitest list`」读的是同一份候选配置，两次会一起漏掉同一个文件。
- **红绿的两个基线分开**（D-4）：用例集合相对 `base` 算（C1 时是初始提交），红跑在运行基线 R 上执行（C1 时是 B0）。v4 两者都是 B0，N 为空，红证会空跑。
- **安全关闭的脱敏边界**（D-9）：超长 URL 密码整段脱敏，私钥头部限长 40 字符，二者都让流式缓冲有确定上限。

## 0c. v6 的变化（r4 审计之后）

输入：`reports/spec-auditor1-codex-c1-r4-20261127-145907.md`、`spec-auditor2-codex-c1-r4-20261127-145907.md`。逐条处理和「v5 → v6 变更清单」见 `reports/planner-response-r5-20261127-1517.md`。三条 Critical 的闭合方式：

- **自检与正式 runner 分权**（D-3）：自检用独立的 OS 账号和 `<repo>.gate-selfcheck/` 目录，这个账号的 Docker 不共享 runner 的任何路径，对 `<runner>/` 没有读写权限。每次正式运行前，驱动核对 runner 是 `main` 的干净检出、工具树校验通过。正式引导复算 `git archive` **解出的文件**，而不只是 Git 树。`gate/tools/` 的来源是受审的清单和 lockfile（属于 gate 面），用 `npm ci --ignore-scripts` 安装，运行前核对。
- **执行快照只含已校验的内容**（D-10）：不复制 `.git/`，拒绝符号链接，校验后整份只读，只把快照交给进程，exec 之前再复核一次。v6.2 进一步封闭窗口：①**前提**——只在确认该 Goal 的全部 Task 进程都已消失之后才建快照，快照放在从不告诉 Worker 的随机路径下，根目录也只读。这样，此时宿主上能写这个快照的同账号进程只剩宿主和启动器自己，它们都不写。②**执行后复核**——进程退出后再算一次树哈希，不一致就丢弃结果。所以在快照存续期间，任何改写都会被发现，被执行的内容必须是校验过的那棵树。剩下的「改写后又恢复原状」需要一个在前提之外存活的同账号进程，作为已知限制写进 SAFETY.md；container 模式只读挂载（c6b）。
- **超长 userinfo 安全关闭**（D-9）：`scheme://` 之后的段，前 257 字节里没有 `:` 时整段打码。

## 0d. v6.1 的变化（H-12，r4b）

按 `review/r4b-brief-c1.md` 修订：落实分派来的 R39、R40、R41、R47、R48、R49，以及 18 条吸收项；另外采纳 C6 的 U-r4b-4。v6 已修好的三条 Critical 不动。逐条见 `reports/planner-response-r4b-20261127-2040.md`。对设计有影响的两点：

- **外部验收**（R49）：在宿主上运行的外部场景，由可信 runner 按受审的 `gate/external.json` 执行并签发记录；`scenario-map` 只认同一 SHA 的这种记录。候选代码仍只在隔离容器里运行，外部场景跑的是仓库里事先声明、经过审查的命令。
- **kill 与放行**（R47）：契约不再承诺「kill 之后绝不启动」，只承诺「kill 生效后不发出放行」。复查与放行之间的竞态在原理上无法消除，由 M5 兜底。

## 0e. v6.2 的变化（H-12，r4b 第二遍）

输入：`reports/spec-auditor1-codex-c1-r4b-20261127-204022.md`、`spec-auditor2-codex-c1-r4b-20261127-204107.md`。逐条见 `reports/planner-response-r4b2-20261127-2052.md`。

- **外部验收的权限边界**（R49 重定）：外部场景的命令只来自 runner 自己的清单，或者经两审放行的清单；在专用账号 `cimedic-external` 下执行，这个账号接触不到 runner 的存证和 PM 的凭证；记录由 runner 在执行结束后自己签发。宿主上只有 runner 写存证。
- **gate 工具每次重新安装**：npm 按 lockfile 的 sha512 逐包核对 tarball，避免复用一个可能被改过的安装目录。
- **快照的执行后复核**（D-10）。
- **脱敏的重叠规则**：安全关闭的 `url_credential` 与别的匹配重叠时，取并集。

## 0f. v6.3 的变化（登记表 R39 口径统一）

R39 的第二个例外不再区分错误码：凡是没有启动痕迹的 `start_worker` dead，一律由存储在同一事务里补写 `worker.exited{crashed}`，`sandbox_unavailable` 也一样。这样状态机只需要处理一种终结信号；C3 对 `sandbox_unavailable` 的停止映射不变（同一 step 先看到 `outbox.dead{sandbox_unavailable}` 就停止，之后的 `worker.exited` 只记录）。见 `reports/planner-response-r4b3-20261127-2100.md`。

## 0g. v6.4 的变化（H-18 接缝，最后一轮，之后冻结）

- **外部验收的签发依据**（S12）：退出状态只来自 runner 自己 `wait` 子进程得到的结果；执行身份写的文件一律不作为签发依据。
- **录像的交接**（S11）：由 PM 用 `--record` 提供，runner 计算哈希并只读交给验收进程。
- **执行快照**（S7、S4）：权威复核放在 `execve` 紧前，中间不能有暂停点或持久化步骤；local-ci 无论执行前还是执行后不符，都退出 4。

见 `reports/planner-response-seam-20261128-0030.md`。

## 1. 对照 `03` §1 原则

| # | 原则 | 涉及？ | 怎么满足 |
|---|---|---|---|
| 1 | 真相只在 Postgres | 间接 | C1 不存状态，只规定事件和视图的形状；默认存储改为 postgres（SQLite 归 c2b） |
| 2 | 一个目标一个推进者 | 否 | C2、C4 |
| 3 | Super-agent 只做决定；不审自己；两审 + gate 才合并 | 是 | 决定契约里没有执行类工具（C1-CON-06a）。gate 只从可信 runner 启动，候选不能改写判定方法，也不能伪造回执；合并只认 runner 对待合并 SHA 的本次运行（C1-GATE-03、05） |
| 4 | 分层单向 | 是 | `arch` + 工厂规则（C1-ARCH-01、02） |
| 5 | 成熟组件，MIT 兼容，版本钉死 | 是 | 依赖全部是 MIT、Apache-2.0、BSD 或 ISC；许可证白名单（C1-GATE-08）；镜像按 digest 钉死 |
| 6 | 出错时安全关闭；日志不带凭证、真实路径、堆栈 | 是 | 配置错误退出 78；安全相关开关求值失败就启动失败，不降级（C1-FLAG-01b）；gate 隔离不可用就拒绝运行（C1-GATE-05c）；流式脱敏不提前吐出（C1-RED-04）；日志全字段过滤（C1-LOG-01）；工厂遇到未知 kind 或配置不合法就启动失败（C1-ARCH-02） |
| 7 | 开源产品化，15 分钟上手，只用合成数据 | 是 | `scripted` provider 不需要模型 key；A 级 quickstart 用 compose 起 Postgres（设计稿 §16.1 的 SQLite 降级口径）。**偏离**：「只装 Node」的路径要等 c2b，写进 REPORT。所有测试样本都是合成的 |
| 8 | 评测诚实 | 部分 | C1 冻结决定 schema；它对模型行为的影响由 C5 的 E0/E1 评测（eval.md 的例外须 Leo 批准，任务 A0b） |

## 2. 对照 `03` §5 工程实践

| 实践 | 怎么落实 |
|---|---|
| 5.1 契约优先 | 本 change 的核心。每个跨上下文接口都有 schema、错误码、超时、幂等性和版本规则；C2～C8 的契约增量统一登记在 amendments-register 里 |
| 5.2 六边形 | `arch` 规则；C1 的五个端口都有 fake，fake 和真实适配器跑同一套端口契约测试（C1-PORT-01） |
| 5.3 小批量 + 开关 | 6 个开关；C1 估计约 650 行 TS（不含 schema JSON、样本、生成文件、驱动）。**超过 600 行**：不拆分，理由是 gate 驱动、契约和配置互相依赖，拆开就要先合并一个没有 gate 的 change，违反 `03` §9。这一点由 Leo 在 A0b 一并批准，记为例外 |
| 5.4 可观测与可靠 | 日志带关联字段；Telemetry 端口；端口表见 §4 |
| 5.5 ADR | 0007（契约以 JSON Schema 为源）、0008（gate 隔离：本版改为可信 runner）、0011（开关在启动时冻结） |
| 5.6 工厂模式 | C1 定义工厂规则和契约测试模板，交付自己五个端口的工厂（C1-ARCH-02，R9） |
| 5.7 开闭原则 | gate 加 `closed-surface` 和 `core-touch`（C1-GATE-09）。**本 change 用到的扩展点**：C1 是第一个 change，没有已有实现，全部是新增。它给后续 change 留的扩展点有：端口加工厂（新 provider、Worker、沙箱都靠注册新 kind）、契约的版本文件（新增 `v<N+1>`）、gate 步骤表（新增步骤只能写进驱动，候选改不了） |

## 3. DDD

C1 **没有业务聚合**。它交付 shared-kernel 的值对象、纯函数和契约：

| 模块（`src/shared-kernel/`） | 内容 | 交付者 |
|---|---|---|
| `ids.ts` | `GoalId TaskId EventId OutboxId TurnId RequestId KillId` 值对象 | C1 |
| `enums.ts` | 全部封闭枚举 | C1 |
| `evidence-pointer.ts` | `EvidencePointer` | C1 |
| `redaction.ts`、`untrusted.ts` | `redact` `redactThenTruncate` `createStreamRedactor` `wrapUntrusted` | C1 |
| `jcs.ts`、`hash-chain.ts` | RFC 8785 规范化、`payloadSha256` `eventHash` `genesisHash` | C1 |
| `hash-chain.ts` 中的 `verifyChain` | 链校验 | **C2** |
| `scope/` | `ScopeGlob` `Scope` `matches`、保护路径表 | **C3**（C1 只放桩函数） |
| `contracts/` | 生成的类型、`validate.ts`、写入管线、`requestHash` `killId` `safeErrorMessage` `resolveTrustedTarget` | C1 |
| `factory.ts` | 工厂辅助（注册表、`dispose` 约定、profile 检查） | C1 |

不变量（每条对应具体场景）：

| 编号 | 不变量 | 场景 |
|---|---|---|
| INV-C1-1 | 任何 ID 值对象的字符串表示都符合 C1-CON-01 | C1-CON-01a |
| INV-C1-2 | 批量和流式脱敏的输出，都不含长度 ≥ 8 字节的已知密钥值，也不含任一模式匹配的 ≥ 8 字节片段；流式的每次中间输出也满足这一点 | C1-RED-01a、03a、04a、04b |
| INV-C1-3 | 写入管线不改写任何结构字段：最终值与原始值在每个结构字段上逐字节相等，否则整体拒绝 | C1-CON-09a [structural]、[unchanged-structure] |
| INV-C1-4 | 只有可信 fixture（锁文件、目录、哈希三者都对上）才是 `origin: fixture` | C1-CON-15a |

## 4. 端口的超时、重试、取消、降级

| 端口 | 超时 | 重试 | 取消 | 失败时 |
|---|---|---|---|---|
| `SecretProvider` | 同步；env 适配器在启动时读取并冻结 | 不适用 | 不适用 | 缺少必需密钥、长度越界 → 启动失败 78 |
| `Clock.now()` | 实现方必须有界：`db-time` ≤ 5 s（随所在查询的 `statement_timeout`）；fake 立即返回 | 否，由调用方决定 | 随调用方的事务或 `AbortSignal` 取消 | 抛 `ClockUnavailable`；**不得**改用进程时钟 |
| `Flags.isEnabled` | 同步读启动时冻结的映射；provider 初始化 ≤ 5 s | 不适用 | 不适用 | 运行期不会失败；启动时见 C1-FLAG-01b |
| `Telemetry.*` | 不阻塞调用方 | v1 没有导出，不重试 | 不适用 | console 或 none |
| `Logger` | 不阻塞：写 stdout 异步排队，队列上限 1000 行 | 否 | 否 | 队列满时丢新行并计数，恢复后输出 `log_dropped` |
| 工厂 `create` | 同步，不做 IO | 否 | 不适用 | `factory_unknown_kind`、`factory_invalid_config`、`factory_fake_in_production` → 启动失败 |

## 5. 关键决定（`03` §3.3 五问）

### D-1 目录与 `arch` 规则
1. **问题**：7 个上下文、每个四层。跨界 import 会让 domain 失去纯度，也会让防腐层失效。
2. **方案**：(a) ESLint `no-restricted-imports`：按字符串模式匹配，相对路径容易漏网；(b) **dependency-cruiser 18.9.0（MIT）解析真实路径**（选）；domain 里的全局 IO 再由 ESLint 禁止。
3. **数据流**：`arch` 步骤 → depcruise → 违规列表 → 回执。
4. **失败**：规则路径写错，规则就形同虚设。应对：每条规则配一个违规样本，在临时骨架里证明它确实能抓到（C1-ARCH-01a）。
5. **验证**：能证明表中每类违规都会被抓到；证明不了覆盖了所有 IO 方式（shared-kernel 自身禁止 IO，堵住了经它间接引入的路径）。

### D-2 契约源：JSON Schema
1. **问题**：契约要同时服务三方：TS 代码；pi 的工具参数（pi-schema 读 JSON Schema）；OpenAPI。还要语言中立，赛后才能对照到别的语言。
2. **方案**：
   - (a) zod 为源导出 JSON Schema：审查者看到的是 TS 代码，不是契约本身；导出的 schema 关键字不受我们控制；
   - (b) TypeBox 为源：既是 TS 又能产出 JSON Schema，但多一个运行时依赖，契约仍藏在代码里；
   - (c) **JSON Schema draft 2020-12 为源，json-schema-to-typescript 生成类型，ajv 做运行时校验**（选）。契约文件本身就是审查对象。
3. **数据流**：`contracts/**/*.json` → `gen:types` → `src/shared-kernel/contracts/generated/*.ts`（提交进仓库）。运行时由 `validate.ts` 预编译 ajv，并追加语义校验。`schema` 步骤负责三件事：重新生成并逐字节比较；检查关键字白名单；比对 LOCK。
4. **失败**：
   - 生成器不支持判别联合（`oneOf` + `const`）→ 在 **D4 第一步**先用小样实测（v5，与 tasks 一致，D0 Q-12）；不可用就**立即停等**（提一条 QUESTION），在 Leo 回答之前不改用手写类型、不换 TypeBox；schema 本身不变（v6，与 tasks D4 和 D0 Q-12 同一个顺序）。
   - 生成物被手改 → `schema` 失败。
   - ajv 与生成的类型不一致 → 运行时一律先过 ajv 再当类型用，类型只是辅助。
5. **验证**：C1-CON-11a 覆盖白名单、生成物、锁定和兼容性。能证明契约文件与代码一致、版本只增不改；证明不了 schema 的语义是对的，这一点靠审计。

### D-3 gate：可信 runner + 驱动掌握判定方法 + 容器隔离（v3 重写）
1. **问题**（r3 审计 Codex C-1/C-2、Kimi C-1）：
   - v2 用基线驱动，但入口仍是候选的 `Makefile`；
   - 驱动调用候选的 npm 脚本，候选可以改脚本或配置，让测试根本不跑；
   - 提交进仓库的 PASS 回执可以手写。
2. **方案**：
   - (a) 远端 CI：参赛仓库截止前才公开，合并前的门禁不能依赖外部服务；
   - (b) 回执加签名：签名密钥在同一台机器上，开发者会话也读得到，不构成信任根；
   - (c) **可信 runner + 驱动掌握命令 + gate 面变更需双审放行 + 合并时现场重跑**（选）。
3. **数据流**：
   1. PM 在 `<repo>.gate-runner/`（main 的独立检出）运行驱动，参数是候选仓库和 S。候选的 `Makefile`、npm 脚本和 `gate/**` 都不在宿主上执行。
   2. 驱动在宿主上：检查工作区干净 → 计算 base → `git clone --no-local` 到临时目录 → 用 gitleaks 扫克隆的工作区和全部历史。
   3. 准备容器（有外网，只运行镜像自带的 npm：`npm ci --ignore-scripts`、`npm audit`；registry 固定为 `registry.npmjs.org`，忽略候选的 `.npmrc`，lockfile 的 `resolved` 必须都在这个 registry 上，**不执行候选代码**）。许可证检查和 SBOM 改在**无网容器**里，用 runner 自己钉死的工具树 `<runner>/gate/tools/`（只读挂载），不从候选依赖树解析（v5，Codex r3 N-C1）。
   4. 执行容器：非 root；只挂载克隆目录；只连本次运行的内部网络，网络里只有一次性 Postgres。驱动按自己的步骤表、用自己写定的命令行逐步运行，每步有超时。
   5. 驱动核对测试报告：报告写在随机路径；报告里的测试文件集合要等于**驱动自己**按固定 glob 枚举的 `tests/<suite>/` 文件集合（不读候选配置，v5）；计数要对得上。
   6. 驱动比较 gate 面和基线：有差异就判 FAIL，除非两名审计者都记下了这份差异的哈希，并通过 `--approve-surface` 传入。
   7. 先清理全部资源，再把输出脱敏（已知密钥里包括本次的数据库 URL 和密码）、用 gitleaks 扫回执，然后先在 `<runner>/runs/` 写回执、SBOM 和记录两者哈希的 `.done`，再以独占创建的方式写入原仓库 `reports/gate/<S>/`（v5：`verify-receipt` 以 `.done` 为完成凭证）。
   8. 合并时，PM 在 runner 上对待合并的 SHA 重跑一次，只认这一次的结果；仓库里的回执只作为证据副本，`verify-receipt` 要求它与 runner 的副本一致。
   - **引导自检**（v5，D0 Q-08；v6 分权）：审计者记下树哈希之前，开发者可以直接跑候选驱动自检；回执第二行 `bootstrap: unaudited`，完成行是 `GATE PASS|FAIL <S> self-check`，`verify-receipt` 一律不认。D11 的验收就是这样一份自检回执。自检只能用独立的 OS 账号和目录运行，对 runner 没有读写权限；正式运行前驱动做 `runner integrity check`。这样，未审计的驱动即使有 Docker 权限，也碰不到正式 runner 的代码和存证。
   - **准备容器的出网**（r4 审计 ① N-C1 / Kimi I-11 仍为 PARTIAL）：v6 **不再加出站白名单**。理由是准备容器里只运行镜像自带的 npm（`--ignore-scripts`，忽略 `.npmrc`，`resolved` 限定为 npmjs，每项都有 `integrity`），候选代码在那里不会执行，没有谁能利用出网。代价是依赖 npm 本身可信，写进 THREAT-MODEL。
   - **引导**：C1 合并之前 main 上没有驱动。正式 gate（A4）用候选的驱动，前提是三条都满足：它的树哈希等于两名审计者记录的值；它只 import `gate/driver/` 内部和 Node 内置模块；没有任何 npm 依赖，这样树哈希就覆盖了全部传递依赖。
4. **失败**：
   - Docker 不可用、镜像缺失、网络建不起来 → 拒绝运行，不回退到宿主执行。
   - 驱动中途崩溃 → 没有完成行或 `.done`，回执无效；下次启动时只回收进程已不存在的那次运行的资源（v5：只看年龄会误删仍在运行的 gate）。
   - 清理失败 → FAIL。
   - 回执扫描命中 → 回执进 `<runner>/quarantine/`，判 FAIL。
5. **验证**：C1-GATE-01～09 的场景，尤其是 05a（宿主文件、凭证、网络都碰不到）、05b（改 driver、Makefile、scripts、eslint 都绕不过）、03b（手写回执被拒）。**证明不了**：
   - 候选测试在自己进程里伪造测试报告的内容。比如一个恶意测试改写 vitest 的结果。这只能靠代码审计、红绿证明和变异检查。THREAT-MODEL 写明：gate 防误伤和低成本绕过，不防在自己进程内蓄意造假的贡献者。r3 审计（Codex C-2）认为这一补偿不足；v5 **不采纳**进一步要求：在同一进程里运行的代码，任何报告格式都能被它改写，签名密钥也在同一台机器上（见方案 b），能做的只有把「漏跑」堵死（驱动自己枚举文件）和把「造假」交给逐行代码审计。这一点写进 REPORT，由 Leo 知悉；
   - 容器逃逸；
   - 宿主 Docker 守护进程本身的安全。

### D-4 场景映射与红绿证明
1. **问题**：`03` §3.4、§6.3 要求每个场景都有同名的验收测试，新增的验收测试在基线上红、在交付提交上绿。另外两处需要改：v2 用子串匹配，`demo` 能被 `demo extra` 满足；C1 自己是第一个 change，基线上没有任何测试工具。
2. **方案**：
   - (a) Cucumber：`03` §3.4 明确不用；
   - (b) 子串匹配：会误配；
   - (c) **按场景名精确匹配，允许 `[行]` 后缀给 Examples 表**（选）；红绿只看新增用例，每个红都记下原因类别。
3. **数据流**：
   - `scenario-map` 在全部测试步骤之后运行，读本次运行的报告。
   - `red-green` 在运行基线 R 的克隆上叠加 S 的验收测试和 `tests/helpers/**`，逐个用例记录失败原因类别。新增用例集合 N 相对 `base` 计算；R 通常就是 `base`，只有 C1 引导时（`base` 上没有 `package.json`）R 取 B0（v5，Codex r3 N-I1）。
   - C1 的基线是测试者的「只有测试」提交：测试文件 + `tests/helpers/` + 只含 vitest 的最小 `package.json` 和 lockfile。
4. **失败**：
   - 新用例在基线上收集失败 → 「不干净的红」→ FAIL。所以测试一律经稳定入口调用；入口不存在时，`importOrFail` 把失败落进用例里。
   - `Known defect` 场景可以通过 `scenario-map`，但会挡住归档。
5. **验证**：C1-GATE-04a、06a。能证明每个场景都有一个被执行、且通过的同名测试，新增用例的红是「功能缺失」造成的；证明不了测试的断言本身足够强，这一点靠审计的变异检查。

### D-5 写入管线：结构字段与自由文本
1. **问题**（v1 审计 C-4）：如果在校验之后递归脱敏所有字符串，glob、步骤 ID、证据指针都可能被改写，Policy 批准的值和持久化的值就不一样了；脱敏标记还可能让字段超长。
2. **方案**：
   - (a) 所有字符串一律脱敏：结构字段会被改写；
   - (b) 只校验，不脱敏：密钥会进入事件和上下文；
   - (c) **用 schema 注解 `x-text` + `x-max-bytes` 区分两类字段**（选）：自由文本先脱敏后截断；结构字段一旦含密钥就整体拒绝；最后再校验一次最终值。
3. **数据流**：原始值 → 校验原始值 → 对 `x-text` 字段做 `redactThenTruncate` → 探测结构字段（脱敏会改变它就拒绝）→ 校验最终值 → 返回最终值。Policy 评估的、持久化的、重放的，都是这个最终值。唯一例外是 `request_hash`，它是原始请求体的指纹，不作为内容持久化，也不交给 Policy。
4. **失败**：拒绝时只报字段路径和原因，不回显值；路径只由 schema 字段名组成。v1 契约里没有开放对象，所以不存在动态键。
5. **验证**：C1-CON-09a 的八行。能证明管线幂等，结构字段不变，限长通过实际管线生效；证明不了模式表之外的密钥格式会被发现（SAFETY.md 写明覆盖范围）。

### D-6 功能开关：OpenFeature，启动时求值并冻结
1. **问题**：OpenFeature 的 `getBooleanValue` 是异步的，端口却需要同步；读取失败时默认 false，会把 `sandbox.container` 悄悄降成 worktree。
2. **方案**：
   - (a) 端口改成异步：所有调用方都要 await，状态机这种纯函数里用不了；
   - (b) **启动时一次性求值六个开关，冻结为同步映射；provider 初始化最多等 5 s**（选，ADR 0011）；
   - (c) 自己写同形接口：调研结论是 OpenFeature 足够轻，没必要。
3. **数据流**：三层配置合并 → `TypedInMemoryProvider` → 逐个求值 → 安全相关开关出错或超时 → 退出 78；其他开关 → 取 false 并告警 → 冻结 → 每个 Goal 创建时写 `flags_snapshot`。
4. **失败**：运行期不会读取失败；启动失败可见、可重试。
5. **验证**：C1-FLAG-01a、01b。

### D-7 保留策略推迟，payload 永不为空
1. **问题**：设计稿 §6 要求 `worker.output` 保留 7 天后清理；但清理 payload 会让覆盖 payload 原文的哈希链无法复算。
2. **方案**：(a) 照设计稿清理，链覆盖原文：清理后 `verifyChain` 失败；(b) 清理时改写历史哈希：违背只追加；(c) **v1 不清理，payload 永不为空，链覆盖 `payload_sha256`**（选），以后按类型清理时链仍可复算。
3. **数据流**：写入时算 `payload_sha256`，进信封、进哈希；payload 原文照常存。
4. **失败**：遇到 null payload，`verifyChain` 返回 `null_payload`（C2）。
5. **验证**：C1-CON-13a 的向量；C2 的 `null_payload` 用例。偏离设计稿 §6 和 §9.6，写进 REPORT。
（v5 按 Codex② r3 I-10 补全五问；v6 删去重复的旧段落。）

### D-8 日志：同一形状，过滤一切可变的名称和值
1. **问题**（v1 审计 C-3）：只脱敏字符串值不够。动态键、深层对象、Error 堆栈都可能带出密钥或真实路径；而 `03` §1 第 6 条禁止日志带凭证、真实路径和堆栈。
2. **方案**：
   - (a) pino 的 `redact` 路径配置：只能列已知路径，挡不住动态键；
   - (b) 只在出口统一过一遍文本：会把正常的结构字段一起破坏；
   - (c) **字段白名单 + 深度上限 + 对键和值都脱敏 + 路径改写 + 安全序列化 Error**（选）。Telemetry 共用同一个过滤函数。
3. **数据流**：`logger.x(obj, msg)` → 只保留顶层白名单字段 → 截断 `detail` 的深度 → 对键和值都脱敏、改写路径 → 键冲突时按插入顺序改名 → 交给 pino。过滤函数本身抛错时，输出同一形状的回退行。
4. **失败**：输出队列满了就丢新行并计数，绝不阻塞调用方。
5. **验证**：C1-LOG-01a、02a。能证明表中列出的输入不会泄漏；证明不了模式表之外的密钥格式会被发现。

### D-9 流式脱敏：与批量结果逐字节相同
1. **问题**（r3 审计 Codex C-3、Kimi I-8）：
   - 私钥块的标记取决于后面有没有 END 行，在 END 到达之前，不能输出任何确定的东西；
   - 超长的 URL 密码没有边界；
   - 已知密钥可能以某个模式的前缀开头，低优先级模式不能抢先提交。
2. **方案**：
   - (a) 只留尾部 256 字节（v1）：长密钥会泄漏；
   - (b) 遇到私钥 BEGIN 就立即输出标记（v2）：没有 END 时，结果与批量不一致；
   - (c) **私钥块期间只保留解析状态，不保留正文；等 END 或流结束再输出唯一标记**（选）。URL 密码的上限定为 256 字节，**超过就整段替换为标记（安全关闭，v5；v4 曾原样放行）**；`scheme://` 之后的段前 257 字节里没有 `:` 时整段打码（v6：v5 的「user 超长不算候选」会让其后的密码原样输出）；私钥头 `BEGIN` 与 `PRIVATE KEY` 之间最多 40 个字符（v5）；批量和流式按同一规则；低优先级匹配必须等所有更早开始的已知密钥候选都被排除才提交。已知密钥不超过 1024 字节，所以「待定文本」的缓冲 ≤ 2048 字节就足够。
3. **数据流**：`push(Buffer)` → 增量 UTF-8 解码 → 状态机（普通 / 候选中 / 私钥块中）→ 输出已经确定的部分 → `end()` 刷出剩余部分。
4. **失败**：缓冲到上限时，按最长匹配规则做出判定。由于 URL 段、私钥头、已知密钥三处都有上限，不会出现「既不能吐出、也无法判定」的情况（v5 补上了 r3 审计指出的私钥头无界前缀）。
5. **验证**：C1-RED-04a 的各行对抗切分（含 v6 的超长 user 与私钥头边界），以及 04b 的随机属性测试。

### D-10 fixture 清单是唯一可信的命令来源
1. **问题**（v2 审计 Codex C-4，r3 审计 Codex C-4、Kimi I-2）：
   - 清单哈希只能证明两次读到的字节一样，证明不了它就是仓库里那份受审过的 fixture；
   - `CIMEDIC_FIXTURES_ROOT` 可以指到别处；
   - C1 与 C8 的清单形状不兼容。
2. **方案**：
   - (a) 只校验清单 schema：仓库外同名的清单也能通过；
   - (b) 把清单存进数据库：无法与受审的代码绑定；
   - (c) **`fixtures/TRUSTED.lock` 随代码审查，把清单哈希、场景的 `base_commit` 和 `base_tree` 一起锁定**（选）。纯函数 `resolveTrustedTarget` 同时核对三件事：清单在仓库自己的 `fixtures/` 里、不是符号链接；哈希与锁文件一致；场景、命令、scope 都在清单里。命令的 argv 只从清单里解析，提交和执行两处都核对 `argv_sha256`。清单形状采用 C8 的版本（R11）。
3. **数据流**：提交（C7）→ `resolveTrustedTarget`（配置根必须是仓库自己的 `fixtures/`；清单及其引用的 `script`、`mock`、`patch` 都必须是 `fixtures/<name>/` 内的普通文件）→ 写入 `goal.received.target.origin`、`manifest_sha256` 和 `acceptance.argv_sha256` → 执行（C6）时再解析一次，哈希不一致就拒绝运行 → `snapshotWorkCopy` 把工作副本复制进 0700 的新目录（不复制 `.git/`，有符号链接就拒绝），按复制后的**实际内容**（含未跟踪、被忽略的文件）算树哈希并核对 `base_tree` / `trusted_trees` → 整份快照（含根目录）改为只读 → 只把快照交给进程，exec 之前在启动器里再复核一次，不一致就不启动 → 进程退出后再复核一次，不一致就丢弃结果（v6.2）（v5，Codex r3 C-4、N-C2；v6，r4 C-2）。
4. **失败**：不可信的目标是 `origin: external`，只能在容器里运行（c6b）；c6b 交付之前，提交时就停止为 `sandbox_unavailable`（R5）。
5. **验证**：C1-CON-15a 的各行（v5 加了 `ref-outside`、`untracked`、`swap-after-snapshot`）。能证明这两个函数的判定是对的、快照不受源目录后续改动影响；「校验通过后替换文件、宿主启动 0 个进程」的端到端用例归 C6、C7（PRD-S13c）。

### D-11 哈希链公式收归 C1
1. **问题**：v1 里公式写在 C2，C7 要独立校验链；两处实现可能不一致。设计稿 §9.6 让哈希覆盖「行内容（含 payload）」，但这样以后就没法清理 payload。
2. **方案**：
   - (a) 公式留在 C2：C7 和测试者没有独立的依据；
   - (b) **公式、字段、编码、数值域和固定测试向量都放进 C1 的版本化契约**（选），哈希覆盖 `payload_sha256` 而不是 payload 原文。
3. **数据流**：存储写入时计算（C2）；trace 导出和 `verify-trace` 时复算（C7）。两边都要跑 `hash-vectors.v1.json`。
4. **失败**：数值超出域、`NaN`、`undefined` → 计算时直接抛错。由此 `1e21` 这类无法精确表示的整数不会进入链（Codex r3 I-7）。
5. **验证**：C1-CON-13a 的三行，其中包括一份不 import 产品代码的独立实现。**偏离设计稿 §9.6**（覆盖的是 `payload_sha256`），v1 不清理 payload，所以对可检测性没有影响，写进 REPORT。

### D-12 工厂（`03` §5.6，v3 新增）
1. **问题**：设计稿 §4.1 和 `03` §5.6 要求所有适配器都由工厂按配置创建：生产环境不能用 fake，未知 kind 不能带着默认实现继续跑，持有资源的对象要统一回收。
2. **方案**：
   - (a) 服务定位器（到处 `registry.get`）：`03` §5.6 明确禁止；
   - (b) 一个上帝工厂：同样被禁止；
   - (c) **每个端口一个工厂，显式注册表，用 C1 提供的辅助函数保证一致的失败语义**（选）。具体适配器只能被它自己的工厂模块和装配入口 import（`adapter-only-via-factory` 规则）。
3. **数据流**：装配入口读配置和开关 → 调各端口工厂的 `create(kind, config)` → 得到端口实现和 `dispose` → 挂到作用域上（进程级或 Goal 级）→ 作用域结束时统一回收。
4. **失败**：未知 kind、配置不合法、生产环境请求 fake、重复注册 → 启动失败，`/readyz` 为 false。
5. **验证**：C1-ARCH-02a 的八行，五个 C1 端口的工厂参数化复用。

### D-13 范围（H-05，v3 新增）
- SQLite 适配器归 c2b：`CIMEDIC_STORE` 默认改为 `postgres`，`sqlite` 暂时拒绝。
- 容器沙箱和真实 Worker 归 c6b：两个开关在 c6b 交付前打开即启动失败，相关配置键保留（契约形状不变）。
- OTel 和 `/metrics` 归 c8b：`CIMEDIC_METRICS_BIND` 和 `OTEL_EXPORTER_OTLP_ENDPOINT` 键保留。
- large 计划的 3～4 步归 c3b：契约仍然允许 4 步，C3 用 `max_plan_steps = 2` 限制。
- **理由**：契约是关闭面（`03` §5.7）。现在就把最终形状定下来，后续 change 只需打开实现，不用改契约。

## 6. 依赖与镜像（v5：2026-11-27 20:44 UTC 实查，`npm view` 与 registry `HEAD` 只读元数据，未下载；下载已由 H-10 批准）

钉版规则：取查询时的 latest；latest 发布不足 72 h 的取上一版（eslint 10.16.0、@redocly/cli 2.84.0 因此未取）。

| 包 / 镜像 | 精确版本 | 许可证 | 用途 | 依据 |
|---|---|---|---|---|
| typescript | **6.0.3** | Apache-2.0 | 编译 | typescript-eslint 8.74.0 的 peer 为 `typescript >=4.8.4 <6.1.0`，7.0.2 不兼容 |
| eslint | 10.15.0 | MIT | lint | 2026-11-13 发布 |
| typescript-eslint | 8.74.0 | MIT | lint | peer `eslint ^10.0.0` |
| dependency-cruiser | 18.9.0 | MIT | arch | |
| vitest | 5.1.2【待验证 `list --json` 不再被 gate 依赖，v5 由驱动自己枚举文件】 | MIT | 测试 | |
| ajv | 8.20.0 | MIT | 校验 | |
| ajv-formats | 3.0.1 | MIT | 校验 | |
| json-schema-to-typescript | 16.0.0 | MIT | 生成类型 | engines `node >=16` |
| zod | 4.6.7 | MIT | 配置校验 | |
| pino | 10.4.0 | MIT | 日志 | |
| yaml | 2.9.1 | ISC | config.yaml | |
| ulid | 3.0.2 | MIT | ID | |
| @openfeature/server-sdk | 1.23.0 | Apache-2.0 | 开关 | peer `@openfeature/core ^1.12.0` |
| @openfeature/core | 1.12.0 | Apache-2.0 | 开关 | |
| @redocly/cli | 2.83.0 | MIT | OpenAPI lint | engines `node >=22.12.0` |
| license-checker-rseidelsohn | 5.0.1 | BSD-3-Clause | 许可证 | **放在 runner 的 `gate/tools/`**，不进候选的依赖（v5） |
| @cyclonedx/cyclonedx-npm | 7.0.1 | Apache-2.0 | SBOM | 同上 |
| gitleaks（官方二进制，宿主） | v8.30.1（2026-03-21） | MIT | 密钥扫描 | release 资产 sha256：`darwin_arm64` `b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5`；`linux_x64` `551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb`；`linux_arm64` `e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080`；`checksums.txt` `061476c21adaf5441516f96f185c1a4706a83cd6329b9b38762271b3d4a52fae`（GitHub API `digest` 字段）。下载后先核对再用 |
| `node:26.13.1-trixie@sha256:f8e5d4bb28fa55c74f1345166a082a10b7c68f22304350c1ce0d18358ae94996` | OCI index（与 `26.13.1` 同 digest，2026-11-28 02:34 UTC 实查）；完整变体，带 git 和 procps（v6.1，C6 U-r4-14；v6 的 `trixie-slim` 没有这两样） | — | gate 准备、执行、无网容器 | registry `HEAD` 的 `Docker-Content-Digest` |
| `postgres:16.16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d` | OCI index，与 infra.md §6（11-26）相同，未漂移 | PostgreSQL License | gate 一次性库（与 C8 共用） | 同上 |

驱动 `gate/driver/` 只用 Node 内置模块，没有 npm 依赖（引导规则的前提）；runner 的 `gate/tools/` 有自己的 `package-lock.json`，不属于驱动树。Node 版本 v26.13.1：`.nvmrc` 写 `26.13.1`，`engines.node` 写 `>=26.13.1 <27`。CLI 诊断命令 `npm run cimedic -- factories` 怎样启动 TS 由开发者定（必须与规格示例里的 `.js` import 后缀兼容；推荐 `tsc` 编译到 git 忽略的 `dist/`）。
