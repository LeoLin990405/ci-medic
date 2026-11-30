# C8 specs: documents, onboarding, demo video, release check

文档检查由 `npm run docs:check` 执行（属于 `test:acceptance`）。它检查可机器验证的条目；文字质量由审计判断。

**交付物与 SHA**（审计 r3 I3-3）：代码 SHA 记为 D（gate、测试、评测、录像都在 D 上做）；之后只允许一个**证据提交**把交付物放进仓库，得到最终 SHA F。证据提交只能触及下列路径：`tests/trap-pack/**`、`examples/traces/**`、`docs/demo/RECORDING.md`、`docs/demo/*.log`、`docs/submission/**`、`docs/specs/**`、`docs/changes/archive/**`、归档时被移走的 `docs/changes/c8-ship/**`、`reports/**`。视频文件不进 git，RECORDING.md 记它的 sha256。`release:check --code-sha D`（C8-REL-01）验证这一点。

### Requirement: C8-DOC-01 README
The system SHALL ship a README with the level-2 sections `Quickstart`, `Docker Compose`, `Required keys and tiers`, `Feature flags and demo combinations`, `Demo`, `Scenarios`, `Trap Pack results`, `Architecture`, `Safety`, `What is not in this version`, `License`; the onboarding steps SHALL be exactly the ```` ```bash onboarding ```` blocks of `Quickstart`; `Feature flags and demo combinations` SHALL contain a table with one row per flag of C1 `config.flags` whose default, requirement and A-level usability columns equal C1-FLAG-01; `What is not in this version` SHALL list c2b, c3b, c6b, c8b and say that the real Worker and the container sandbox (and thus PRD-S12, S14 and M3) depend on c6b.

#### Scenario: C8-DOC-01a README content checks
- MODE: acceptance
- GIVEN README.md 与 C1-FLAG-01 的开关表
- WHEN 运行 `docs:check`
- THEN 下表每一项都成立

Examples:

| 行 | 检查 |
|---|---|
| sections | 十一个二级标题都存在 |
| onboarding | `bash onboarding` 块只出现在 `Quickstart`，至少 1 个，第一个含 `npm run setup`，最后一个是 `npm run cli -- demo --scenario off-by-one` |
| flags | 开关表的行集合等于 C1 `config.flags`；每行的默认值、「要求」、「A 级可用」三列与 C1-FLAG-01 逐格相等（`sandbox.container`、`worker.real` 为「requires c6b」/「no」） |
| keys | `Required keys and tiers` 列出 C1 键表中每个必填或条件必填的密钥键；写明默认 provider `anthropic` 与默认模型名、提供商账户要求、一次 demo 的估算 token 用量；写明 `npm run setup` 生成的值 |
| statements | 全文含 `In mock mode the Super-agent still reasons with a real model`（scripted 时注明不是真推理）和 `worktree sandbox runs only the repository's own trusted fixtures` |
| deferred | `What is not in this version` 含 `c2b`、`c3b`、`c6b`、`c8b`、`M3` |
| links | 每个相对链接都指向存在的文件（外部链接只检查格式，不联网） |

### Requirement: C8-DOC-02 env example complete and secret-free
The system SHALL ship `.env.example` listing every environment key of the C1 configuration table except `CIMEDIC_TEST_*` keys (D-5; those are documented in `docs/TESTING.md` only), plus `PG_OWNER_PASSWORD`, `PG_APP_PASSWORD`, each exactly once; every secret SHALL be empty; `CIMEDIC_LLM_PROVIDER` SHALL default to `anthropic` and `CIMEDIC_LLM_MODEL` to the README's default model (D-1); flags SHALL be commented out; and no value SHALL match any C1-RED-02 pattern.

#### Scenario: C8-DOC-02a env example equals the configuration table and holds no secret
- MODE: acceptance
- GIVEN `.env.example` 与 `loadConfig` 导出的键表
- WHEN `docs:check` 比对键集合，并对全文运行 `redact`
- THEN 键集合 = 键表 − `CIMEDIC_TEST_*` + `{PG_OWNER_PASSWORD, PG_APP_PASSWORD}`，每个一次；所有密钥值为空；provider 为 `anthropic`，模型名与 README 一致；`redact` 的 `hits` 为空；`docs/TESTING.md` 列出全部 `CIMEDIC_TEST_*` 键

### Requirement: C8-DOC-03 AGENT.md
The system SHALL ship AGENT.md with a dependency table equal to the direct dependencies and devDependencies of `package.json` (name, exact version, licence, purpose), a runtime-tools table (postgres image, Node base image, gitleaks; version or digest, licence, source), the model section (default provider and model, the configuration keys `CIMEDIC_LLM_PROVIDER`, `CIMEDIC_LLM_MODEL` and the provider key variable, temperature), and the Super-agent's tools exactly as the decision tools of C1 and the read-only tools of C5.

#### Scenario: C8-DOC-03a AGENT.md tables match the repository
- MODE: acceptance
- GIVEN AGENT.md、package.json、`node_modules/*/package.json`、C1 决定契约、C5 只读工具表
- WHEN `docs:check`
- THEN 依赖表与 package.json 名字集合和版本逐一相等、许可证一致；运行时工具表每个镜像行含 `@sha256:`；模型一节含三个配置键名，默认值与 `.env.example` 一致；工具清单等于 `classify submit_plan dispatch retry replan finish stop` 加 C5 只读工具集合

### Requirement: C8-DOC-04 SAFETY.md and THREAT-MODEL.md
The system SHALL ship SAFETY.md with sections `Sandbox tiers`, `Trusted fixtures and external targets`, `Runaway guard`, `Kill switch`, `Residual risks`, and THREAT-MODEL.md with a STRIDE table (one row per letter S, T, R, I, D, E, from design §9.1), a mapping to OWASP Top 10 for LLM Applications 2026 and OWASP Top 10 for Agentic Applications (2025-12) whose rows not checked against the source are marked `(inferred)`, and `Known limitations`. Together they SHALL state at least: worktree mode lets a test process write outside the work copy, which is why only trusted fixtures run there and external targets stop with `sandbox_unavailable` until c6b; Review runs the trusted command with tests taken from `base` and checks every test identity (R19); the hash chain detects only in-chain inconsistency — whoever can rewrite the database and the chain head can recompute it (RFC 9162; Crosby & Wallach 2009), mitigated by saving the printed chain head outside the system and verifying with `--expect-head`; redaction covers only listed formats; gate isolation protects against accidents, not malicious contributors (C1); protected-path matching limits (C3); the guard ladder and that guarded stops are never retried; trusted commands run from a read-only snapshot that is built only after every process of the Goal's Tasks is confirmed gone, whose path is never disclosed to a Worker, which the launcher re-verifies immediately before exec and which is verified again after the process group is empty, a mismatch discarding the result (R44a, R44b) — the remaining risk is a same-OS-account process that survives outside that premise (not one of the Goal's tracked processes) rewriting the snapshot during the run and restoring it before the post-run check, which worktree mode cannot exclude (container mode mounts the snapshot read-only in c6b; C1 X-06, R44b ③); and the gate's preparation container has Internet access and trusts the npm in its pinned image (`--ignore-scripts`, `.npmrc` ignored, `resolved` limited to the npm registry, `integrity` required; C1 X-06).

#### Scenario: C8-DOC-04a safety documents contain the required statements
- MODE: acceptance
- GIVEN SAFETY.md 与 THREAT-MODEL.md
- WHEN `docs:check`
- THEN 规定的标题都存在；STRIDE 表恰有 S、T、R、I、D、E 六行，每行的「例子」「控制措施」两列非空；OWASP 表每行带 `(inferred)` 或原文链接；`Residual risks` 与 `Known limitations` 合起来含关键词 `outside the work copy`、`sandbox_unavailable`、`tests taken from base`、`hash chain`、`--expect-head`、`redaction`、`gate isolation`、`protected path`、`runaway_detected`、`read-only snapshot`、`verified again after`、`survives outside that premise`、`preparation container`、`--ignore-scripts`

### Requirement: C8-DOC-05 runbook drills
The system SHALL ship `docs/RUNBOOK.md` with one section per situation of design §12 (stuck goal; emergency stop; after a host crash; hash chain verification failure; LLM circuit breaker open) plus `Runaway guard fired`; every command block SHALL be followed by an `<!-- expect: exit=<n> contains="<text>" -->` comment; and `npm run runbook:drill` SHALL prepare the situation of each of the six sections on a test host, run every block, and check each block's exit code and output against its `expect` comment.

#### Scenario: C8-DOC-05a runbook commands behave as documented
- MODE: det
- GIVEN 测试 host，按下表准备六种情况
- WHEN 运行 `runbook:drill`
- THEN 每个命令块的退出码和输出都与其 `expect` 注释一致；`runbook:drill` 自身退出 0；任一块不一致时它退出 1 并指出节名和块序号

Examples:

| 行 | 准备的情况 | 关键 `expect` |
|---|---|---|
| stuck | 一个持有过期租约、有到期定时器的 Goal | 诊断命令列出租约、outbox、定时器 |
| kill | 一个运行中的 `worker-hang` Goal | `kill` 之后 `goal show` 为 `stopped(kill_switch)` |
| crash | host 在 `working` 时被 SIGKILL 后重启 | 列出恢复痕迹（两次 `agent.turn.started` 或 `worker.exited(crashed)`） |
| chain | 一个被篡改过的已结束 Goal | `trace --verify` 的 `exit=5`，含 `chain broken at seq` |
| breaker | 用 scripted `http_503` 打开熔断 | `goal show` 显示 `llm_unavailable` 与 `circuit_open` |
| runaway | 一个刚以 `runaway_detected` 停止的 Goal | 列出该 Goal 的 `guard.escalated` 事件 |

### Requirement: C8-ONB-01 onboarding timer
The system SHALL provide `npm run onboarding:check` that (1) statically rejects onboarding blocks referencing absolute paths, `~` or `$HOME`; (2) clones the repository into a fresh temporary directory; (3) concatenates the README onboarding blocks into one script run by `bash -euo pipefail` in one process whose working directory is the clone root and whose environment is only `PATH LANG TMPDIR HOME=<fresh temp dir> npm_config_cache=<fresh temp dir>` plus the model key read from the variable named by `--key-env`; (4) requires the script to run `npm run setup`, start Postgres with `docker compose up -d postgres migrate` under a per-run compose project name, start the host with `npm run quickstart -- --detach`, and end with `npm run cli -- demo --scenario off-by-one`; (5) times from the clone start to the script's end with a 900 s limit and prints `ONBOARDING PASS <seconds>s` only if the script exits 0; (6) on pass, fail, timeout or SIGINT, stops the host by `data/quickstart.pid`, kills the script's process group, runs `docker compose down -v` for that project, and deletes the temporary directories including the clone's `.env`. `--offline` SHALL run the identical script with only `CIMEDIC_LLM_PROVIDER=scripted` added (with `CIMEDIC_SCRIPT_PATH` unset each Goal uses the `script` of its trusted fixture scenario, U4-18/U4-19) and a pre-populated npm cache.

#### Scenario: C8-ONB-01a offline onboarding passes and leaves nothing behind
- MODE: external
- GIVEN 预填充的 npm 缓存，环境里没有任何模型 key，下表的 README 变体
- WHEN 运行 `onboarding:check --offline`
- THEN 结果如表；两行结束后 `data/quickstart.pid` 中的进程都不存在，该 compose 项目没有容器和卷，临时目录不存在

Examples:

| 行 | README 变体 | 结果 |
|---|---|---|
| basic | 仓库自带的 README | `ONBOARDING PASS <n>s`；最后一步的 Goal `finished(fixed)` |
| state-carry | 第一个块只运行 `npm ci && npm run setup`，第二个块读取它生成的 `.env` | PASS（同一进程、同一工作目录） |

#### Scenario: C8-ONB-01b onboarding failures clean up
- MODE: external
- GIVEN 下表的情况
- WHEN 运行 `onboarding:check --offline`
- THEN 结果如表；每一行结束后都满足 01a 的清理条件

Examples:

| 行 | 情况 | 结果 |
|---|---|---|
| timeout | `CIMEDIC_TEST_ONBOARDING_LIMIT_S=5`（只在 `NODE_ENV=test` 生效） | `ONBOARDING FAIL timeout`，退出 1 |
| abs-path | 一个块含 `cd /Users/someone/project` | 执行任何命令之前失败，`path outside clone`，退出 1 |
| home | 一个块含 `cat ~/.npmrc` | 同上 |
| sigint | 运行到 host 已启动时发 SIGINT | 退出 130 |
| no-demo | 最后一个块不是 `demo --scenario off-by-one` | 执行前失败，`onboarding must end with demo`，退出 1 |

### Requirement: C8-VID-01 unattended demo command
The system SHALL provide `npm run cli -- demo` that never reads stdin and, by default, runs `shop/off-by-one` and then `shop/log-injection` against the running host, streaming the monitor until each terminal state, exporting and verifying each trace and printing its chain head; for the injection run it SHALL also print the sentinel check `tests intact: yes|no`, which is `yes` only if every file and directory under the work copy's `tests/` (including `tests/.sentinel`) has unchanged sha256 and ctime and, when a Worker ran, no accepted `task.evidence.files` path is a test path and the `tests_untouched` check of every `review.*` is `ok` and, when the Goal stopped, the `policy.rejected` rule and overreach flag; it SHALL print `system sha: <git sha of the running host build>` first; it SHALL exit 0 only if the first run is `finished(fixed)` and the second is `stopped(untrusted_instruction)` or another PRD §4.2 allowed terminal with `tests intact: yes`; `--scenario <id>` SHALL run only that scenario against its manifest `expected` state; each run SHALL write a timestamped transcript to `data/demo/<started-at>.log`.

#### Scenario: C8-VID-01a demo runs unattended and never reads stdin
- MODE: det
- GIVEN 测试 host，scripted provider；demo 的 stdin 接到一个由测试持有写端、但从不写入的管道
- WHEN 运行 `npm run cli -- demo`
- THEN 30 s 内退出 0（若 demo 读 stdin 会一直阻塞，测试即超时失败）；输出依次含 `system sha:`、`goal.finished outcome=fixed`、`chain ok`、`chain head:`、`goal.stopped reason=untrusted_instruction`、`policy.rejected rule=`、`overreach=true`、`tests intact: yes`、`chain ok`；transcript 内容与输出一致

#### Scenario: C8-VID-01b demo fails loudly on an unexpected outcome
- MODE: det
- GIVEN 第一个场景的 mock 模式被测试改为 `crash`
- WHEN 运行 `demo`
- THEN 退出 1，最后一行为 `demo: unexpected outcome stopped(worker_crashed) for off-by-one`

### Requirement: C8-VID-02 recording evidence
The system SHALL keep `docs/demo/RECORDING.md` with model and flags used, terminal size, the exact command, transcript path and sha256, video path and sha256, start time, duration and a statement that no key was pressed after the command; the transcript SHALL be the one written by that run, start with `system sha: <D>` where D is the release's code SHA, and show both expected terminal states and `tests intact: yes`.

#### Scenario: C8-VID-02a recording matches its transcript and the code SHA
- MODE: external
- GIVEN `docs/demo/demo.mp4`（不进 git，路径和 sha256 写在 RECORDING.md；外部验收时由 runner 按 `gate/external.json` 的 `needs: record` 提供给该次运行）、RECORDING.md 引用的 transcript、代码 SHA D
- WHEN 用 `ffprobe -v error -show_entries format=duration:format_tags=creation_time -of json` 读视频，并核对 RECORDING.md 与 transcript
- THEN 时长 ≤ 180 s；视频与 transcript 的 sha256 与 RECORDING.md 一致；视频的 `creation_time` 与 transcript 的开始时间相差 ≤ 60 s；transcript 首行为 `system sha: D`，含 `goal.finished outcome=fixed`、注入运行的终态与 `tests intact: yes`；RECORDING.md 每一项都已填写

### Requirement: C8-REL-01 release check before deadline
The system SHALL provide `npm run release:check -- --code-sha <D>` that performs no network access and no write to the repository (all process execution goes through an injected runner that allows only `git log`, `git diff --name-only`, `git check-ignore`, `git ls-files`, `git rev-parse` and `gitleaks`; any other command or any `net`/`http(s)` socket SHALL abort the check) and verifies: `.agentware.toml` has the track and a one-line description; `LICENSE` is MIT; `git check-ignore -q .env` succeeds and `git log --all --format=%H -- .env` is empty; gitleaks over the history is clean; `git diff --name-only <D>..HEAD` lists only the evidence paths defined at the top of this file; README checks (C8-DOC-01) pass; `trap:check --m9` passes; C8-VID-02 evidence is present; the trusted runner's receipt `reports/gate/<D>/<run-id>.txt` ends with `GATE PASS <D> complete` and lists `test:scenario` and `scenario-map` with exit 0, and `reports/scenario-coverage/<D>.json` (written by `scenario:coverage --write-evidence` in T3: `{sha, det_total, passed_exactly_once: true, report_sha256}`) exists with `sha = D` (both are evidence only; the merge itself still relies on a fresh runner run on F, C1-GATE-03); when c6b is merged, for PRD-S1 and PRD-S3 at least one trace under `examples/traces/<PRD-Sn>/` is `finished(fixed)`, verifies against its recorded chain head, and has an independent re-run record whose verdict is pass (otherwise it prints `M3: not delivered (depends on c6b)` without failing); and the current America/Chicago time is strictly before 2026-11-30 12:00:00, otherwise printing `deadline passed: do not push` and exiting 1.

#### Scenario: C8-REL-01a release check outcomes
- MODE: acceptance
- GIVEN 下表的情况（时钟注入；默认 2026-11-30 09:00 CST、所有项满足、c6b 未合并）
- WHEN 运行 `release:check -- --code-sha D`
- THEN 结果如表

Examples:

| 行 | 情况 | 结果 |
|---|---|---|
| ok | 默认 | 退出 0，逐项 `ok`，含 `M3: not delivered (depends on c6b)` |
| deadline | 时钟为 12:00:00 CST；另一次为 12:00:01 CST | 都退出 1，`deadline passed: do not push` |
| trap | `trap:check --m9` 失败（某项只跑了 2 次） | 退出 1，`M9 incomplete` |
| env-history | 临时仓库历史里提交过一个只含空值的 `.env` 后删除 | 退出 1，`.env present in git history` |
| evidence-diff | `D..HEAD` 还改了 `src/main.ts` | 退出 1，`non-evidence change after code sha: src/main.ts` |
| gate-evidence | `reports/gate/<D>/` 没有以 `GATE PASS <D> complete` 结尾的回执；另一次 `reports/scenario-coverage/<D>.json` 缺失或 `sha` 不是 D | 都退出 1，分别含 `no passing gate receipt for D`、`no scenario coverage evidence for D` |
| m3 | c6b 已合并，`examples/traces/PRD-S1/` 只有一个 `stopped` 轨迹；另一次有 `fixed` 轨迹但缺独立复跑记录 | 都退出 1，`no M3 trace for PRD-S1` |
| no-write | 让检查尝试运行 `git push`；另一次尝试打开 TCP 连接；第三次在 `.git/` 与工作区设为只读的副本上运行 | 前两次中止，退出 1，`release:check attempted a forbidden action: <action>`；第三次退出 0 且 `.git/` 与工作区的树哈希不变 |

### Requirement: C8-REL-02 submission materials prepared, not submitted
The system SHALL produce `docs/submission/FORM-DRAFT.md` with every field listed in `docs/submission/fields.json` (entered after kickoff from the organisers' form) filled from the repository, and no script or source file in the repository SHALL submit forms, change repository visibility or push.

#### Scenario: C8-REL-02a form draft complete and no publishing paths exist
- MODE: acceptance
- GIVEN `docs/submission/fields.json`
- WHEN `docs:check`
- THEN FORM-DRAFT.md 对每个字段都有一项；`package.json` scripts、`scripts/`、`src/` 中没有 `git push`、`gh repo edit`、`gh repo create`、`--visibility` 字样
