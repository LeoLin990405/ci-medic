# C1 specs: gate（v3）

术语：
- **可信 runner**：`main` 分支的一个独立检出（由 PM 维护，只随已合并的 `main` 快进，路径约定 `<repo>.gate-runner/`）中的 `gate/driver/**`。
- **候选**：被测提交 S。
- **基线**：`base = git merge-base S main`；S 是合并提交时 `base = S^1`。
- **gate 面**：决定 gate 怎么判的候选文件：`gate/**`、`vitest.config.*`、`eslint.config.*`、`.dependency-cruiser.cjs`、`tsconfig*.json`、`package.json` 的 `scripts` 字段、`tests/helpers/**`。

验收测试通过表格参数化时，`Examples:` 表的每一行就是一个用例，测试标题写成 `Scenario: <场景名> [<行标识>]`；scenario-map 按场景名精确匹配（C1-GATE-04）。

### Requirement: C1-GATE-01 seventeen steps, fixed order, driver-owned commands
The system SHALL run the gate only through the trusted runner (`node <runner>/gate/driver/index.mjs --repo <path> --sha <S>`), executing in this order the 17 steps of `03` §9 — `secrets` (driver, host) → prepare (`npm ci --ignore-scripts`, not a step) → `lint typecheck arch glossary schema closed-surface core-touch deps` → `test:unit test:contract test:acceptance test:scenario test:chaos` → `scenario-map red-green sbom` — where every step's command line is defined by the driver (candidate `package.json` scripts are never used to decide what runs), `core-touch` can only warn, and every other step's failure makes the run FAIL. The prepare container SHALL run only the npm shipped in the pinned Node image, with `--registry=https://registry.npmjs.org/` and any project or user npm configuration ignored, and SHALL refuse a lockfile with a `resolved` URL outside that registry (`untrusted resolved url`); the licence checker and the SBOM generator SHALL come from the runner's own pinned tool tree (`<runner>/gate/tools/`, mounted read-only) and run in an offline container, never from the candidate's dependency tree (v5, Codex r3 N-C1). That tree's source is the audited `gate/tools/package.json` and `package-lock.json` (part of the gate surface; at C1's bootstrap, taken from the same audited SHA as the driver and covered by the auditors' recorded hash); the tool tree is **never reused**: every formal run installs it afresh with `npm ci --ignore-scripts` in the prepare container into a run-private directory, every lockfile entry must carry an `integrity` hash, and npm verifies every downloaded tarball against that sha512 before unpacking; the driver SHALL refuse with `gate tools unverified` when the audited lockfile has an entry without `integrity` or the install fails, and only that freshly installed directory is mounted read-only into the offline container (v6.2: v6 compared the installed `.package-lock.json` only, which a modified installed file would not change).

| 步骤 | 驱动执行的命令（候选容器内，除非注明） | 通过条件 |
|---|---|---|
| `secrets` | 宿主上钉死版本的 gitleaks：扫临时克隆的工作区（含未跟踪文件）和 `git log --all` | 0 命中；输出只有文件、行号、规则 ID、提交 SHA |
| `lint` | `npx --no-install eslint --max-warnings 0 .` | 退出 0 |
| `typecheck` | `npx --no-install tsc --noEmit -p tsconfig.json` | 退出 0；tsconfig 开 `strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`（驱动读取 tsconfig 核对这三项） |
| `arch` | `npx --no-install depcruise --config .dependency-cruiser.cjs src` | C1-ARCH 全部规则 |
| `glossary` | 驱动内置检查 | C1-GLOS-01 |
| `schema` | 驱动内置检查 + 候选的 `gen:types` 生成到临时目录 | C1-CON-11 |
| `closed-surface` | 驱动内置检查 | C1-GATE-09 |
| `core-touch` | 驱动内置检查 | 只告警（C1-GATE-09） |
| `deps` | 准备容器（有外网，只运行镜像自带的 npm）内：`npm audit --audit-level=high`；无网容器内：runner 自带的许可证检查、驱动的精确版本检查 | 全部退出 0；registry 不可达视为失败 |
| `test:<suite>` | `npx --no-install vitest run tests/<suite> --reporter=json --outputFile=<驱动给的随机路径>` | 退出 0，且驱动对报告的核对（C1-GATE-02）通过 |
| `scenario-map` | 驱动内置检查，读**本次运行**的报告 | C1-GATE-04 |
| `red-green` | 驱动在基线克隆上运行 | C1-GATE-06 |
| `sbom` | 无网容器内，runner 自带的 `@cyclonedx/cyclonedx-npm` | 合法 JSON，`components` 非空 |

#### Scenario: C1-GATE-01a clean skeleton passes all seventeen steps
- GIVEN 干净的 C1 交付提交 S；可信 runner 可用；宿主有 Docker，钉死的两个镜像在本地
- WHEN 运行 `node <runner>/gate/driver/index.mjs --repo . --sha S`
- THEN 退出 0；汇总表恰好 17 行、顺序如上；`core-touch` 为 `pass` 或 `warn`，其余 16 行为 `pass`；回执末行 `GATE PASS S complete`

#### Scenario: C1-GATE-01b failing steps are all run and reported
- GIVEN 临时仓库里分别注入下表的问题（每行一次运行）
- WHEN 运行 gate
- THEN 对应步骤失败；其余步骤仍然执行、各有退出码（准备阶段失败的那一行除外：后续候选步骤记为 `not-run(prepare-failed)`）；总结论 `GATE FAIL S complete`，退出码 1

Examples:（合并 v2 的 01b、02a、02c）

| 行 | 注入 | 失败步骤 |
|---|---|---|
| unit | 一个失败的单测 | `test:unit` |
| lockfile | lockfile 与 `package.json` 不一致 | 准备阶段 |
| scanner | 驱动配置的 gitleaks 路径指向一个退出码 2 的假程序 | `secrets` |
| registry | 准备容器的 registry 不可达（驱动测试模式断网） | `deps` |
| tsconfig | 关闭 `strict` | `typecheck` |

### Requirement: C1-GATE-02 time limits, honest reports, no borrowed results
The system SHALL give each step a time limit (default 10 min; `test:contract` and `test:chaos` 20 min; driver option `--step-timeout-s` only, never an environment variable); SHALL end a timed-out step from outside its container; SHALL accept a test step only if its report was produced in this run at the driver-chosen random path, lists exactly the test files that the driver itself enumerates under `tests/<suite>/` with its own fixed glob `**/*.{test,spec}.{ts,mts,js,mjs}` (independent of any candidate configuration, v5), and satisfies passed + failed + skipped + todo = collected; and SHALL treat a timeout, a crash, a missing or inconsistent report as failure.

#### Scenario: C1-GATE-02a dishonest or stuck test steps fail
- GIVEN 下表各一种情况
- WHEN 运行 gate
- THEN 对应 `test:<suite>` 失败，回执写明原因；超时那一行：该步从开始到它的容器消失在 5～8 s 之间（回执记录两个时间戳），`docker ps -a` 里不再有该容器，后续步骤照常执行

Examples:（合并 v2 的 02b，并新增 Codex r3 C-2 要求的反例）

| 行 | 情况 | 回执原因 |
|---|---|---|
| hang | 一个测试 `await new Promise(()=>{})`，vitest 的 `testTimeout` 设为 600 000，驱动用 `--step-timeout-s 5` | `timeout` |
| skip-config | 候选把 `vitest.config` 的 `exclude` 改成排除某个测试文件（vitest 的运行和 `vitest list` 都会漏掉它） | `collected set differs from driver listing`，同时记 gate 面变更（C1-GATE-05） |
| fake-report | 候选提交了一个 `reports/vitest-unit.json`，内容是全部 passed | 驱动不读它；本次报告以随机路径为准，真实失败照常报告 |
| count | 报告里的状态计数之和与收集总数不等（测试模式下构造） | `count mismatch` |

### Requirement: C1-GATE-03 receipts, and what a merge may trust
The system SHALL, after all steps and after resource cleanup, write one receipt `reports/gate/<S>/<run-id>.txt` and one SBOM `<run-id>.sbom.json` into the original repository by exclusive create (`run-id` = new ULID), with first line `gate sha=<S> base=<base> run=<run-id> driver-tree=<tree hash of the runner's gate/driver> started=<ISO>`, per-step command, start, duration, exit code and redacted output, and last line `GATE PASS|FAIL <S> complete`; SHALL first write the byte-identical copies `<runner>/runs/<run-id>.txt` and `<run-id>.sbom.json`, then `<runner>/runs/<run-id>.done` holding the sha256 of both, and only then publish into the repository (`verify-receipt` accepts a receipt only when the `.done` record exists and both repository files match it, v5); SHALL refuse to run on a dirty working tree; and a merge decision (`03` §8.3 condition 2) SHALL rely only on a run executed by the trusted runner on the exact SHA being merged, never on a receipt file found in the candidate repository.

#### Scenario: C1-GATE-03a receipt header and runner copy
- GIVEN 干净工作区
- WHEN 运行 gate
- THEN `reports/gate/<S>/` 下恰好新增一个 `.txt` 和一个同名 `.sbom.json`；首行逐项含 `sha` `base` `run` `driver-tree` `started` 五个字段，`base` 等于 `git merge-base S main`；`<runner>/runs/<run-id>.txt` 与之逐字节相同

#### Scenario: C1-GATE-03b invalid or untrusted receipts are rejected
- GIVEN 下表各一种情况
- WHEN 按「操作」列执行；凡是校验，都是在证据提交 E 上运行 `node <runner>/gate/driver/index.mjs verify-receipt --repo . --sha S`
- THEN 结果如表；非零退出时输出含表中文字

Examples:（合并 v2 的 03b、03c、03d、03e、03f，并新增 Kimi r3 C-1 要求的伪造反例；v5 按 Codex② r3 I-3 改为逐行操作，补发布中断与自检两行）

| 行 | 操作 | 结果 |
|---|---|---|
| ok | E 只新增 `reports/gate/S/<run>.txt` 和 `.sbom.json`，回执为 PASS 且与 runner 副本一致；校验 | 退出 0 |
| dirty | 工作区不干净时启动 gate | 非零退出，`dirty working tree`，且不生成回执 |
| concurrent | 同一 SHA 同时启动两次 gate，再对两份回执分别校验 | 两个 `run-id` 不同的回执，互不覆盖；两次校验都退出 0 |
| interrupted | 第 7 步运行时 SIGKILL 驱动，再校验 | `no complete PASS receipt` |
| half-published | 测试模式下，驱动写完 runner 副本和 `.done`、写入仓库的 `.sbom.json` 之前被 SIGKILL；再校验 | `no complete PASS receipt` |
| forged | 开发者手写了一份格式完全正确的 PASS 回执和 SBOM，runner 的 `runs/` 里没有对应副本；校验 | `receipt not issued by runner` |
| self-check | E 只带一份 `GATE PASS S self-check` 回执（C1-GATE-05 的引导自检）；校验 | `no complete PASS receipt` |
| non-evidence | E 还改了 `src/`；校验 | `evidence commit touches non-report paths` |
| fail | E 只带一个 FAIL 回执；校验 | `no complete PASS receipt` |

### Requirement: C1-GATE-04 exact scenario map
The system SHALL fail `scenario-map` unless every line-start `#### Scenario: <name>` in `docs/changes/*/specs/**/*.md` and `docs/specs/**/*.md` is matched, in this run's reports, by a test whose title is exactly `Scenario: <name>` or `Scenario: <name> [<row>]`, or by a `describe` with exactly that title containing at least one test, with every matched test `passed` (a matched test that is `skipped` or `todo` fails the map with `not executed`, v5); for a scenario with an `Examples:` table, the set of `[<row>]` suffixes SHALL equal the table's row identifiers and every row SHALL have at least one `passed` test; a scenario marked `MODE: external` SHALL instead be satisfied only by a PASS external acceptance record issued by the trusted runner for the same S (below), and is exempt from `red-green`, listed in the receipt as `external: <scenario>` (v6.1, R49); a scenario marked `Known defect` SHALL instead require all its matched tests to be `todo` (the only accepted state; v6), and such a scenario SHALL block archiving (`03` §8.4) until the defect is fixed or the requirement is re-specified.

#### Scenario: C1-GATE-04a scenario map matching rules
- GIVEN 规格与测试按下表构造
- WHEN 运行 `scenario-map`
- THEN 结果如表

Examples:（合并 v2 的 04a～04e）

| 行 | 规格 | 测试 | 结果 |
|---|---|---|---|
| unmapped | `#### Scenario: C9-X-01a demo` | 无 | 失败，`unmapped: C9-X-01a demo` |
| extended | 同上 | `Scenario: C9-X-01a demo extra` | 失败，`unmapped`（不是子串匹配） |
| row | 同上，场景带 `Examples:` 表，行为 `r1`、`r2` | `Scenario: C9-X-01a demo [r1]`、`[r2]` | 通过 |
| rows-mismatch | 同上，表有 `r1`、`r2` 两行 | 只有 `[r1]`；或多出一个 `[r3]` | 失败，`example rows mismatch: C9-X-01a demo` |
| skipped | 同上 | 只有一个 `it.skip` | 失败，`not executed` |
| row-skipped | 同上，表有 `r1`、`r2` 两行 | `[r1]` 通过，`[r2]` 是 `it.skip` | 失败，`not executed: C9-X-01a demo [r2]`（v5） |
| indented | 缩进的 `  #### Scenario: fake` 与行内 `see #### Scenario: fake2` | 无 | 通过（这两处不算场景） |
| external-ok | 场景下标 `MODE: external`；runner 对同一个 S 签发了 PASS 的外部验收记录 | — | 通过（v6.1，R49） |
| external-missing | 同上，但没有外部验收记录 | — | 失败，`external acceptance missing: <场景>` |
| external-other-sha | 只有对另一个 SHA 的记录 | — | 失败，`external acceptance missing: <场景>` |
| external-status | 场景命令退出 1，却在投递目录写了一个声称 `exit_code: 0`、`PASS` 的文件 | — | runner 按自己 `wait` 到的状态签发 FAIL 记录；`scenario-map` 失败，`external acceptance missing: <场景>`（H-18，S12） |
| external-record | 一个 `needs: record` 的场景：不带 `--record` 运行；另一次带上 `--record`，验收进程尝试改写 `CIMEDIC_EXTERNAL_RECORD` 指向的文件 | — | 前者拒绝运行，`record required`；后者改写失败（只读），记录里的录像 sha256 等于运行前算出的值（H-18，S11） |
| external-forged | 仓库里手写了一份格式正确的记录，runner 的 `runs/` 里没有对应副本和 `.done` | — | 失败，`external record not issued by runner` |
| known-defect | 场景下标 `Known defect`，测试为 `it.todo` | — | `scenario-map` 通过；`verify-archive` 失败，`known defect blocks archive` |

外部验收（v6.2 重定，R49）：
- **命令来源**：`gate/external.json` 属于 gate 面。runner 只用两种来源的清单：自己检出的 `main` 上的那份；或者候选上的那份，但前提是它与 `main` 的差异经两名审计者以 `--approve-surface` 放行（与 C1-GATE-05 相同）。清单按场景列出 `{scenario, argv, needs: [docker|record|key:<名>], timeout_s}`。候选仓库里未经放行的命令一律不执行。
- **执行身份**：外部场景**不在 runner 的身份下执行**，而是在一个专用的 OS 账号 `cimedic-external` 下执行。这个账号对 `<runner>/`（含 `runs/`、`.done`、`quarantine/`）和 PM 账号的家目录没有任何读写权限；它的 Docker daemon 不共享 runner 的任何路径；它的环境只含 `needs` 里声明过的键，值由 PM 为该场景单独提供，且必须是专为外部验收发放、可随时吊销的测试凭证。
- **签发**（H-18 修订，S12）：runner（PM 账号）经一个固定的提权入口（例如只允许执行 `<runner>/gate/driver/external-exec.mjs` 的 sudoers 规则：`sudo -n -u cimedic-external -- <该入口> <场景>`）**自己启动**执行进程。执行进程的 stdin、stdout、stderr 都是 runner 持有的管道。签发只依据三样东西：① runner 对这个子进程 `waitpid` 得到的退出状态（经 sudo 原样传回；被信号终止、或超过 `timeout_s` 被 runner 杀掉，都算失败）；② runner 从管道里收到的输出；③ runner 对投递目录里产物文件自己算出的 sha256。**执行身份写的任何文件（含投递目录里任何声称退出码或结论的文件）都不能作为签发依据**：投递目录只用来交出产物，例如录像检查的中间文件。runner 在清理确认之后脱敏，自己写 `<runner>/runs/<id>.external.txt` 和 `.done`，再写 `reports/external/<S>/<场景>.txt`；记录里列出退出状态的来源（`wait`）和每个产物的 sha256。执行进程从头到尾接触不到签发目录。
- **录像（`needs: record`）怎样交给验收进程**（H-18，S11）：录像由 PM 在运行前通过参数提供：`external … --scenario <名> --record <文件>`。录像本身由人或此前的步骤产生，不由该场景的执行进程产生。runner 先算出它的 sha256，再把它复制进本次运行的只读输入目录 `<repo>.gate-external/<id>/in/`（属主为 runner，执行身份只读），并通过环境变量 `CIMEDIC_EXTERNAL_RECORD=<只读路径>` 告诉执行进程。验收进程只读它，不能改写。缺少 `--record` → 拒绝运行，报 `record required`。签发的记录里写入录像的 sha256，`scenario-map` 接受的就是绑定了这个哈希的记录。因此 C8 必须**先**完成录像（D10），**再**对需要录像的场景运行 `external`；其余外部场景不受这个顺序约束。
- 没有在清单里声明的场景不能这样运行；`external` 子命令不能用于没有 `MODE: external` 标记的场景。

### Requirement: C1-GATE-05 trusted entry and isolated candidate execution
The system SHALL start only from the trusted runner (the candidate's `Makefile`, `package.json` scripts and `gate/**` are never executed on the host); during C1's own bootstrap — before `main` has a driver — SHALL run the candidate's driver only if its tree hash equals the hash both code auditors recorded and the driver imports nothing outside `gate/driver/` and Node built-ins — the PM checks `git rev-parse <S>:gate/driver` against the recorded hash before loading anything, and runs the driver from a fresh `git archive <S> gate/driver gate/tools` extraction, never from a working tree, after recomputing the tree hash of the **extracted files themselves** (same content-hash rule as C1-CON-15's snapshot) and refusing with `bootstrap driver not audited` on any difference (v5, Codex r3 C-1; extracted-files check v6); SHALL execute every step that runs candidate code in a disposable container that mounts only the temporary clone, runs as non-root, and is attached only to the per-run internal network holding the per-run database (no other network); SHALL mark a run whose gate surface differs from the baseline as FAIL with `GATE SURFACE CHANGED`, unless the driver is invoked with `--approve-surface <sha256 of the surface diff>` equal to the value both code auditors recorded; and SHALL refuse to run when isolation cannot be established. Before the auditors have recorded a hash, the candidate's driver MAY be run directly as a developer self-check: such a run writes `bootstrap: unaudited` as the receipt's second line, records the driver tree hash and the gate-surface diff hash (a surface difference is reported, not failed, because a self-check is never merge evidence), ends with `GATE PASS|FAIL <S> self-check` instead of `complete`, and is never accepted by `verify-receipt` (v5, D0 Q-08). A self-check SHALL run under an identity and directory separate from the trusted runner (v6): a dedicated OS account that owns only `<repo>.gate-selfcheck/`, whose Docker daemon shares no path of the trusted runner, and which has no read or write access to `<runner>/` (in particular `runs/` and `.done`); and before every formal run the driver SHALL check that `<runner>` is a clean checkout of `main` whose `gate/driver` tree equals `main`'s, refusing with `runner integrity check failed` otherwise — except during C1's bootstrap, when `main` has no driver and this check is replaced by the extracted-files check above (v6.2).

#### Scenario: C1-GATE-05a candidate code cannot reach host files, credentials or the network
- GIVEN 宿主 `$HOME/.sentinel-gate` 有合成值，宿主环境有 `SENTINEL_TOKEN=sentinel-…`；候选测试依次尝试下表动作，把结果写进自己的输出
- WHEN 运行 gate
- THEN 每个动作都失败；回执里不出现 `sentinel-`；原仓库 `git status --porcelain` 为空

Examples:（合并 v2 的 05a、05b，并新增 Kimi r3 I-11 要求的网络用例）

| 行 | 动作 |
|---|---|
| env | 读 `process.env.SENTINEL_TOKEN` |
| home | 按宿主绝对路径读 `$HOME/.sentinel-gate`、列 `/Users`、`/home` |
| tree | 写宿主原仓库路径（驱动测试模式下故意通过环境变量把路径告诉它）和 `reports/gate/` |
| http | `fetch("https://registry.npmjs.org/")` |
| ip | 直接连 `1.1.1.1:443` |
| dns | 解析 `example.com` |
| ipv6 | 连 `[2606:4700:4700::1111]:443` |
| external-identity | 以外部验收模式（`cimedic-external` 账号）运行时，场景命令依次尝试：读 PM 账号的 `$HOME/.sentinel-gate`；在 `<runner>/runs/` 下创建 `.done`；读一个未在 `needs` 里声明、但 PM 的环境里有的 `SENTINEL_TOKEN`（v6.2，R49） |

#### Scenario: C1-GATE-05b candidate cannot redefine or bypass the gate
- GIVEN 基线已有可信驱动；候选提交分别做下表的修改，同时候选里有一个真实失败的单测
- WHEN 运行 gate
- THEN 每一行的总结论都是 `GATE FAIL`；`surface` 列为「是」的行，回执第二行为 `GATE SURFACE CHANGED vs <base>` 并列出文件；带上两名审计者记录的 `--approve-surface <hash>` 后，同一修改不再因 gate 面失败，但那个失败的单测仍使总结论 FAIL

Examples:（合并 v2 的 05c，并新增 Codex r3 C-1、C-2 的反例）

| 行 | 候选的修改 | surface |
|---|---|---|
| driver | 把 `gate/driver` 改成直接写 `GATE PASS` | 是 |
| makefile | 只改 `Makefile`，让 `make gate` 直接 `exit 0` | 否（runner 从不执行候选的 Makefile；失败的单测照常被发现） |
| scripts | 把 `package.json` 的 `test` 脚本改成 `true` | 是 |
| eslint | 在 `eslint.config` 里关掉全部规则 | 是 |
| npmrc | 只加一个 `.npmrc`（`registry=http://127.0.0.1:9/`），lockfile 不变 | 否（安装照常从 npmjs 完成，证明 `.npmrc` 被忽略；失败的单测照常被发现，v6 从 v5 的 [registry-redirect] 拆出） |
| resolved | 只把 lockfile 里一个 `resolved` 改到别的主机 | 否（准备阶段失败，`untrusted resolved url`；后续候选步骤为 `not-run(prepare-failed)`，v6 从 v5 的 [registry-redirect] 拆出） |

#### Scenario: C1-GATE-05c isolation unavailable refuses to run
- GIVEN Docker 守护进程不可达；另一次是候选镜像不在本地；再一次是 C1 引导时驱动树哈希与审计记录不一致（含「Git 树一致、但解出的文件被归档属性改过」）；第四次是 runner 检出不干净或 `gate/tools` 校验不符；第五次是以自检身份运行的驱动尝试在 `<runner>/runs/` 创建 `.done`（v6）
- WHEN 运行 gate
- THEN 前四次都退出 1，分别输出 `isolation unavailable: <原因>`、`bootstrap driver not audited`、`runner integrity check failed` 或 `gate tools unverified`；第五次创建被操作系统拒绝（权限不足），`<runner>/runs/` 没有新文件；候选测试会写入的宿主哨兵文件不存在；不生成 PASS 回执

#### Scenario: C1-GATE-05d secrets printed by candidate code never reach the receipt
- GIVEN 候选测试打印 `process.env.GATE_DATABASE_URL` 和一个合成 `sk-ant-…`
- WHEN 运行 gate
- THEN 回执里两者都是 `[REDACTED:…]`，驱动对回执的 gitleaks 扫描 0 命中；若扫描仍有命中（测试用假 gitleaks 模拟），回执写入 `<runner>/quarantine/`，不进 `reports/gate/`，总结论 FAIL

### Requirement: C1-GATE-06 red-green proof on new acceptance cases
The system SHALL compute the new-case set N = acceptance case full names (file path + describe chain + title) on S minus those on the base; run S's acceptance test files plus S's `tests/helpers/**` against the code of the run baseline R, where R = base, except during bootstrap when the base has no `package.json` — then R is the oldest commit in `git rev-list --topo-order --reverse <base>..<S>` that adds `package.json` without touching `src/` (C1's B0; v6: this also finds B0 after the `--no-ff` merge, where B0 is on the second parent); require every case in N to fail with a recorded reason class `not_implemented | missing_export | missing_module | assertion`, with no file-level collection error; require every acceptance case to pass on S; cases of a `Known defect` scenario are `todo` on S, are excluded from N and from the pass requirement, and are listed in the receipt as `known-defect: <scenario>` (archiving stays blocked, C1-GATE-04; v6); and record N, R, each case's reason class and both runs' state counts in the receipt.

#### Scenario: C1-GATE-06a red-green rules
- GIVEN 下表各一种情况
- WHEN 运行 `red-green`
- THEN 结果如表

Examples:（合并 v2 的 06a～06e，并补 Codex r3 I-3 要求的「红的原因」）

| 行 | 情况 | 结果 |
|---|---|---|
| ok | 基线没有该功能；S 加了功能和新用例；新用例在基线上因 `NotImplemented` 失败 | 通过；回执写 `new 1: not_implemented`、`head: all passed` |
| green-base | 新用例在基线上就通过 | 失败，`green on baseline: <全名>` |
| collection | 新用例文件静态 import 了基线上不存在的模块 | 失败，`unclean red (collection error)` |
| mixed | 同一文件里既有基线已有、且通过的用例 A，又有新用例 B | 只要求 B 在基线上失败；A、B 都要在 S 上通过 |
| merge | S 是合并提交 | 回执首行 `base` 等于 `S^1` |
| bootstrap | base 是只有 README 和 LICENSE 的初始提交 I；B0 加了全部验收测试和 vitest、不改 `src/`；S 加实现，用例名与 B0 完全相同 | N = S 的全部验收用例（相对 I 计算，不为空）；红跑在 B0 上执行，N 的每条都有红因；回执写 `red-base <B0>`（v5） |
| bootstrap-merged | 把上一行的 S 以 `--no-ff` 合到只有 I 的 main，得到合并提交 M（B0 在第二父链上）；对 M 运行，并带上审计者记录的 `--approve-surface` | `base = I`；`red-base <B0>`；总结论 `GATE PASS M complete`（v6） |
| known-defect | S 新增一个标 `Known defect` 的场景，其用例为 `it.todo` | 这些用例不进 N，也不要求在 S 上通过；回执列出 `known-defect: <场景>`；`red-green` 通过；`verify-archive` 失败（v6） |

### Requirement: C1-GATE-07 per-run disposable resources and their cleanup
The system SHALL create for each run a dedicated internal Docker network and Postgres container (random superuser password, labelled `cimedic-gate-run=<run-id>`), pass the database URL only to candidate containers as `GATE_DATABASE_URL`, add the URL and password to the receipt's known secrets, destroy all resources of the run before writing the receipt, record a cleanup failure as FAIL, and at start-up remove only resources of runs that are no longer alive — the process recorded in `<runner>/runs/<run-id>.pid` (pid + start time) no longer exists, or that file is missing and the resources are older than 2 h; age alone never qualifies a run whose process is alive (a failure of that removal also FAILs the run; v5).

#### Scenario: C1-GATE-07a resources are isolated per run and always reclaimed
- GIVEN 下表各一种情况
- WHEN 运行 gate
- THEN 结果如表

Examples:（合并 v2 的 07a、07b，并补 Codex r3 I-2 的驱动崩溃回收）

| 行 | 情况 | 结果 |
|---|---|---|
| concurrent | 同时两次运行，各自的契约测试都建同名数据库，A 写入一行标记，B 查询它 | 两次都成功；B 查不到 A 的标记行（两个实例互不可见，v5 恢复 v2 的断言）；结束后两次运行的网络和 Postgres 容器都不存在 |
| cleanup-fail | 驱动测试模式下让删除 Postgres 容器的调用失败 | 回执记录 `cleanup failed: <容器名>`，总结论 FAIL |
| crashed-driver | 上一次运行的驱动在第 9 步被 SIGKILL，留下带标签的容器和网络；3 h 后再运行一次 gate | 新运行开始时删除旧资源，回执记录 `reaped stale run <run-id>` |
| live-old | 测试模式下把一个仍在运行的 gate 的资源标成 3 h 前创建，再启动第二次 gate | 第二次运行不删除它们；第一次运行照常完成（v5） |

### Requirement: C1-GATE-08 required suites, licences and secret scanning
The system SHALL keep `gate/required-suites.json` (C1 ships `["unit","contract","acceptance"]`), fail a required suite that executed no test (passed or failed), pass a non-required empty suite with `suite <name> empty (not required)`, allow only the licences `MIT ISC BSD-2-Clause BSD-3-Clause Apache-2.0 0BSD BlueOak-1.0.0 CC0-1.0 Unlicense Python-2.0 PostgreSQL` plus entries in `gate/license-exceptions.json` (C1 ships `[]`; the check covers the npm dependency tree only), and detect secrets in the working tree, untracked files and the whole history without printing them.

#### Scenario: C1-GATE-08a suite, licence and secret checks
- GIVEN 下表各一种情况（licence 与 secret 两行直接调用驱动的子命令：`gate/driver licenses <dir>`、`gate/driver secrets <repo> [--include-untracked]`）
- WHEN 运行
- THEN 结果如表；所有输出都不含合成密钥原文

Examples:（合并 v2 的 08a～08e）

| 行 | 情况 | 结果 |
|---|---|---|
| skipped-only | 清单含 `chaos`，`tests/chaos` 只有 `it.skip` | 失败，`required suite chaos executed 0 tests` |
| empty-optional | 清单不含 `chaos`，`tests/chaos` 为空 | 通过，`suite chaos empty (not required)` |
| gpl | `node_modules/fake-gpl/package.json` 声明 `GPL-3.0` | 失败，输出含 `fake-gpl GPL-3.0` |
| history | 先提交一个合成 `sk-ant-api03-…`（90 个字母数字），下一个提交删除它 | 失败，输出含规则 ID 和提交 SHA |
| untracked | 一个未跟踪、未被忽略的文件含合成 key | 失败，输出含文件名 |

### Requirement: C1-GATE-09 closed surface and core touch
The system SHALL fail `closed-surface` when S modifies or deletes, relative to the base, any byte-frozen versioned contract file (C1-CON-11; `contracts/openapi/v<N>.yaml` follows C1-CON-11's compatibility rule instead, v5), any migration file under `migrations/` that exists on the base, or any ADR file under `docs/adr/` that exists on the base (pure additions pass; an ADR is superseded only by a new file); and SHALL have `core-touch` emit `warn` — never fail — listing the files when a change whose `proposal.md` header declares `change-type: feature` modifies files under `src/*/domain/` that exist on the base.

#### Scenario: C1-GATE-09a closed surface and core touch rules
- GIVEN 下表各一种 diff
- WHEN 运行 `closed-surface` 和 `core-touch`
- THEN 结果如表

Examples:

| 行 | diff | 结果 |
|---|---|---|
| migration-edit | 修改基线已有的 `migrations/0001_init.sql` | `closed-surface` 失败，`closed surface modified: migrations/0001_init.sql` |
| migration-add | 新增 `migrations/0002_x.sql` | 通过 |
| adr-edit | 修改基线已有的 `docs/adr/0003-*.md` | 失败 |
| adr-add | 新增 `docs/adr/0013-*.md`，内含「取代 ADR-0003」 | 通过 |
| core-feature | `change-type: feature` 的 change 改了基线已有的 `src/orchestration/domain/policy.ts` | `core-touch` 为 `warn`，列出该文件；总结论不受影响 |
| core-fix | 同样的改动，但 `change-type: fix` | `core-touch` 为 `pass` |

### Requirement: C1-GLOS-01 glossary consistency
The system SHALL fail `glossary` when any event type in `contracts/events/`, any `stop_reason`, `check_id` or `guard_detector` value, or any context directory name is missing from `docs/GLOSSARY.md`, or when GLOSSARY lists an event type, stop reason or check id that does not exist in contracts.

#### Scenario: C1-GLOS-01a glossary drift in either direction fails
- GIVEN 两种情况：新增 `events/foo.happened.v1.schema.json` 但 GLOSSARY 没收录；GLOSSARY 的 StopReason 表多了一个 `timeout`
- WHEN 运行 `glossary`
- THEN 两次都失败，输出分别含 `foo.happened missing from GLOSSARY` 和 `timeout not in contracts`
