# C1 foundation — tasks（v6.4）

一张清单，按生命周期顺序排列（`03` §8.2）。「角色」列是该任务唯一的执行角色；同一个 change 里，一个 Agent 只担一个角色。角色的具体人选见 `coord/DECISIONS.md` 的 H-09～H-11：开发者 Grok（C1 只用 Grok），审计者①② 都是 Codex（两个互相独立的会话，同厂商，独立性有限），测试者 Claude，评测者 MiniMax（C1 不跑评测，见 eval.md）。证据写进 `reports/<role>-<task>-<YYYYMMDD-HHMM>.md`。

**C1 是第一个 change，有几处特殊安排：**
- 开赛时 main 上只有一个初始提交（`README.md` 占位和 `LICENSE`）。测试者在它之上提交「只有测试」的基线提交 B0：测试文件、`tests/helpers/`（含 `importOrFail`），以及只含 vitest 的最小 `package.json` 和 lockfile。`red-green` 的新增用例集合 N 相对初始提交计算（因此是全部验收用例），红跑在 B0 上执行（C1-GATE-06 的运行基线 R，v5）。
- main 上还没有可信驱动。D11 的自检直接跑候选驱动，回执完成行是 `GATE PASS <sha> self-check`，不能作为合并凭据（C1-GATE-05，v5）。A4 的正式 gate 用候选里的 `gate/driver`，前提是它的树哈希与两名代码审计者在 A1 报告里记下的值一致，并且只用 Node 内置模块（C1-GATE-05、ADR 0008）。
- **不拆分**（design §2 第 5.3 行）。

| ID | 角色 | 内容 | 验收标准 | 证据命令 |
|---|---|---|---|---|
| A0 | 审计者①②（Codex × 2，独立会话） | 规格审计，绑定聚合哈希；第 3、4 轮按 H-05 只审「上一轮的发现修好没有 + 本轮 diff」 | 两人都给 MERGE，或第 4 轮后由 Leo 逐条裁定剩余的 Important | 哈希命令见 `changes/README.md` |
| A0b | Leo | 高风险批准；同时批准三项例外：eval（eval.md）、超过 600 行（design §2）、gate 引导规则（design D-3） | `coord/DECISIONS.md` 有批准记录和原话 | — |
| T1 | 测试者（Claude） | 每个 `#### Scenario:` 写验收测试，放 `tests/acceptance/c1/`；`Examples:` 表按行参数化，标题写成 `Scenario: <完整名> [<行>]`；故意违规的样本都在 `os.tmpdir()` 下的临时骨架里构造 | 场景数 = 规格中行首 `#### Scenario` 的数目（53）；表行数与规格一致 | `grep -c '^#### Scenario' specs/*.md`；`npx vitest list tests/acceptance/c1 --json` |
| T2 | 测试者 | 在 B0 上运行，贴原始输出 | 全部 failed；没有收集错误；每个用例的失败原因类别是 `not_implemented`、`missing_export`、`missing_module` 或 `assertion`；通过 + 失败 + 跳过 + todo = 收集总数。唯一例外是标 `Known defect` 的场景：其用例写成 `it.todo`，不计入「全部 failed」（C1-GATE-04、06，v6；C1 目前没有这类场景） | `npx vitest run tests/acceptance/c1 --reporter=json` |
| D0 | 开发者（Grok） | 读规格，提 QUESTION | 每条有编号、问题、推荐答案；涉及契约或安全的标「停等」 | 贴 QUESTION 列表 |
| D1 | 开发者 | 骨架、依赖、桩函数（C1-SKL） | Canon TDD 证据：测试清单，以及每个新测试的红和绿 | `npx vitest run tests/unit/skeleton` |
| D2 | 开发者 | `arch` 规则、ESLint 限制、工厂辅助与五个端口的工厂（C1-ARCH） | 同上 | `npx depcruise --config .dependency-cruiser.cjs src && npx eslint --max-warnings 0 .` |
| D3 | 开发者 | shared-kernel 值对象与 INV-C1-1 | 同上 | `npx vitest run tests/unit/shared-kernel` |
| D4 | 开发者 | 全部 schema、样本、OpenAPI、LOCK（C1-CON-01～08、12、15、16） | 同上；**第一步**先做 json-schema-to-typescript 对 `oneOf` 判别联合的小样实测，贴出结果（不可用就停等） | `npx vitest run tests/unit/contracts` |
| D5 | 开发者 | `gen:types`、`validate.ts`、写入管线、辅助函数（C1-CON-09、11、13） | 同上 | `npm run gen:types && git diff --exit-code src/shared-kernel/contracts/generated` |
| D6 | 开发者 | 配置、SecretProvider、开关（C1-CFG、C1-SEC、C1-FLAG） | 同上 | `npx vitest run tests/unit/config` |
| D7 | 开发者 | Redactor 批量和流式、`wrapUntrusted`（C1-RED）、INV-C1-2 | 同上 | `npx vitest run tests/unit/shared-kernel/redaction*` |
| D8 | 开发者 | 日志过滤、Telemetry 端口、各端口 fake（C1-LOG、C1-PORT） | 同上 | `npx vitest run tests/unit/logging tests/contract/ports` |
| D9 | 开发者 | gate 驱动：可信 runner 入口、步骤表、容器隔离、报告核对、gate 面比较、回执与 runner 副本、资源回收（C1-GATE-01～03、05、07、08） | 同上 | `node gate/driver/index.mjs --repo . --sha "$(git rev-parse HEAD)"` |
| D10 | 开发者 | `scenario-map`、`red-green`、`glossary`、`closed-surface`、`core-touch`、`verify-receipt`、`verify-archive`（C1-GATE-04、06、09，C1-GLOS） | 同上 | 同上 |
| D11 | 开发者 | 自检：gate 全绿；开一个全新的子会话做一次对抗自审，Important 全部修完；写开发报告 | 自检回执第二行 `bootstrap: unaudited`，末行 `GATE PASS <sha> self-check`（v5），并列出 gate 面差异哈希（A1 据此记录 `--approve-surface` 的值）；需要 Docker 的步骤由 PM 代跑（H-11），代跑时用独立的自检账号和 `<repo>.gate-selfcheck/` 目录，该账号对 `<runner>/` 没有任何读写权限（C1-GATE-05，v6） | 同上 |
| D12 | 开发者 | `docs/PROCESS.md`：写入「C5 的 E0 交付之前不得把 `decision.v1` 接到真实模型」，以及 runner 的使用和合并规则 | 文件里有这两节 | `grep -n "decision.v1" docs/PROCESS.md` |
| A1 | 审计者①②（Codex × 2） | 代码审计，绑定 commit SHA，按「需求 → 场景 → 测试 → 代码」逐条打勾；逐行审 `gate/driver/**` 和 `gate/tools/` 的清单，在报告里写下两者的树哈希、gate 面差异哈希和 B0 的 SHA（v6）；随机抽 3 个新单测，在它们实现之前的提交上重跑，必须失败；做下面的变异检查 | 两人都给 MERGE，记录的树哈希一致 | 见审计报告 |
| A2 | 开发者 | 先生成归档内容（需求增量并入 `docs/specs/`，目录移到 `docs/changes/archive/`），提交为最终候选 SHA F | F 包含归档 | `git log -1` |
| A3 | 审计者①② | 对 F 的 diff 做增量审计（只看 A2 的归档改动） | 两人都给 MERGE | 见审计报告 |
| A4 | PM（本会话） | 在可信 runner 上对 F 跑 gate；满足 `03` §8.3 五条后合并（`git merge --no-ff`）；合并后在 main 上再跑一次 gate；把 runner 快进到新 main | 两份回执都是 PASS | C1 引导：先核对 `git rev-parse F:gate/driver` 与 `F:gate/tools` 等于 A1 记录的树哈希；`git archive F gate/driver gate/tools` 解到新目录，按 C1-CON-15 的内容哈希规则复算解出的文件，一致后按 C1-GATE-01 安装并校验 `gate/tools`；再运行 `node <解出目录>/gate/driver/index.mjs --repo . --sha F --approve-surface <A1 记录的值>`。合并后在 main 上对合并提交 M 再跑一次（同样带 `--approve-surface`，红跑基线按 C1-GATE-06 的 `rev-list` 规则找到 B0）。之后：`node <runner>/gate/driver/index.mjs --repo . --sha <S>` |

## 变异检查（A1 必做，至少 5 项，结果写进审计报告）

1. 把 `context-public-entry-only` 的规则路径改成匹配不到任何文件 → C1-ARCH-01a [cross-context] 必须失败。
2. 把 Redactor 中 `known_secret` 的最小长度从 8 改成 0 → C1-RED-01a [short-known] 必须失败。
3. 让流式脱敏在遇到私钥 BEGIN 时立即输出标记 → C1-RED-04a [pk-eof] 必须失败。
4. 驱动改为执行候选的 `package.json` 脚本 → C1-GATE-05b [scripts] 必须失败。
5. `verify-receipt` 不再比对 runner 副本 → C1-GATE-03b [forged] 必须失败。
6. 写入管线跳过结构字段探测 → C1-CON-09a [structural] 必须失败。

## 完成定义

满足 `03` §8.3 的五条和 §8.4 的四条；`gate/required-suites.json` 为 `["unit","contract","acceptance"]`；AGENT.md 的依赖表列出 C1 引入的每个依赖（名称、精确版本、许可证、用途）。
