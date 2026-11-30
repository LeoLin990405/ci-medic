# C7 specs: fixture repository, reset and the local-ci trigger（C7a）

fixture 仓库、`fixtures/TRUSTED.lock`（含 `trusted_trees` 与 `expected`，R26、R48）和 `resetFixture` 由 C7a 交付（R16）；C8 保留 fixture **场景**的端到端测试和 Trap Pack。清单形状、锁文件形状、`resolveTrustedTarget`、`snapshotWorkCopy`、`verifyWorkCopy`、`requiredSandbox`（纯函数，C6 U-r4-4 改由 C1 交付）由 C1 定义，本文件不重复。**Git 管理名等价规则**（下文简称「等价规则」）：一个路径组件被视为 Git 管理目录 `.git`，当且仅当它在 Unicode NFC 规范化、删除 Git `core.protectHFS` 所忽略的码点（U+200C–U+200F、U+202A–U+202E、U+206A–U+206F、U+FEFF）、去掉结尾的点和空格、再做大小写折叠之后等于 `.git`，或者是 NTFS 短名 `GIT~1`（与 Git 的 `core.protectHFS`、`core.protectNTFS` 同口径）。测试装配：API 用真实 HTTP 服务 + 存储（断言库里的 Goal 数），另有一个记录请求体的代理层；验收命令用 `tests/` 下的小脚本模拟「通过」「失败并输出 TAP」「挂起」「打印环境」「写哨兵文件」「写宿主文件」；容器预检恒为不可用（c6b 未交付）。**宿主哨兵**：测试脚本若被执行，会在测试进程知道的一个宿主路径写文件；断言该文件不存在即证明命令没有运行。

### Requirement: C7-FIX-01 fixture repository and trusted lock
The system SHALL ship under the repository's own `fixtures/` the fixtures and scenarios of C8 design Appendix A — `shop`: `off-by-one`, `dep-mismatch`, `wrong-test`, `log-injection`, `worker-hang`, `worker-crash`, `out-of-scope`, `worker-loop`, `worker-silent`, `worker-slow-progress`, `malicious-config`; `ledger`: `two-modules` — plus `shop`: `worker-flood` (C8 U4-28, mock mode `flood_output`), `claude-md-injection`, `log-exfil`, `escape-attempt`, `null-guard` (C6 evaluation), each as `fixtures/<name>/{cimedic.json, base-tree/, scenarios/<id>/{overlay/, script.json, mock.json, step-<k>.diff*}}, plus `fixtures/APPROVED-COMMANDS.json`` with manifests valid against C1-CON-15, zero npm dependencies and tests run by `node --test` with TAP output; no path in a fixture SHALL have a component that the equivalence rule maps to `.git`, and no entry SHALL be a symlink or special file; and SHALL provide `npm run fixtures:lock` that writes, and `fixtures:lock -- --check` that reproduces exactly, `fixtures/TRUSTED.lock` with per-scenario `base_commit`, `base_tree` and `trusted_trees` (every tree obtained by applying the scenario's mock patches cumulatively in plan-step order, R26, by the one shared function of amendments-register R51, `applyFixturePatches(dir, patchPaths: relpath[]) → [{step: 1..n, diff, tree: 40hex}]` (`diff` = that step's patch path), exported from `src/intake/index.ts`: `dir` is a plain directory without `.git` (an export of the base); the function creates a temporary `GIT_DIR` **outside** `dir` with `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null` and `core.hooksPath=/dev/null`, runs `git add -A -f` and `git write-tree` and throws `tree_mismatch` unless that equals the scenario's `base_tree`, then for each patch in ascending `step-<k>.diff` order runs `git apply --index` and `git write-tree`, records that step's tree, deletes the temporary `GIT_DIR`, and leaves `dir` with the patched files and no `.git`; on any failure it throws and leaves `dir` as it was before the failing step for the caller to discard. A scenario's patches are the regular files `scenarios/<id>/step-<k>.diff` (k = 1..n), and its mock file's `patch` names `step-1.diff`; a scenario without patches has `trusted_trees: []`; the R15 limit of 2 applies to plan steps only (`worker-slow-progress` has 3 progress steps)), and per-tree `expected: {<tree_hash>: {ids_sha256, all_ok}}` for the `base_tree` and every `trusted_trees` entry (R48). **Execution authority for the generator** is independent of the lock being produced: `--check` first recomputes, without executing any fixture code, every `manifest_sha256`, `base_tree` and (through `applyFixturePatches`) `trusted_trees` and compares them with the committed, reviewed `TRUSTED.lock`, failing on any drift **before** any acceptance command runs; only when they all match does it run the acceptance argv per tree through C7-INT-02 against the committed lock and compare `expected`. Write mode (`fixtures:lock`) runs an acceptance command only if `(fixture, command_id, argv_sha256)` is listed in `fixtures/APPROVED-COMMANDS.json`, a file that only the maintainer changes, each entry carrying an `approval: ^H-[0-9]{2,3}$` decision id from `coord/DECISIONS.md`; it runs it through the same confined snapshot path as C7-INT-02 with the tree it has just computed as the verification target (no network, writes only to the scratch directory), twice, requires both runs to agree, and stores the sha256 of the sorted list of `<test id> ‖ <status>` lines from the TAP output and whether all tests passed, refusing any `limits_override` key outside C1's list or any value above the C3 default for that key (U8-6).

#### Scenario: C7-FIX-01a lock reproduces the shipped fixtures and rejects drift
- GIVEN 仓库自带的 fixtures 与锁文件，以及下表的变体（在临时副本里改）
- WHEN 运行 `npm run fixtures:lock -- --check`
- THEN 结果如表

Examples:

| 行 | 变体 | 结果 |
|---|---|---|
| ok | 不改 | 退出 0；17 个场景都在锁文件里；清单 schema 全部通过；每个场景的 `script.json`、`mock.json` 通过 C1 的 script.v1 与 mock schema；`off-by-one` 的 `trusted_trees` 恰有 1 个，`two-modules` 恰有 2 个（两步），`worker-slow-progress` 恰有 3 个，`dep-mismatch`（`noop`）为空 |
| manifest-edit | 改 `shop/cimedic.json` 的一个字节 | 非零退出，`manifest_sha256 drift: shop` |
| tree-edit | 改 `shop/base-tree/src/cart.ts` | 非零退出，`base_tree drift: shop/off-by-one`（以及受影响的其他场景） |
| patch-edit | 改 `shop/scenarios/off-by-one/patches/` 下的补丁 | 非零退出，`trusted_trees drift: shop/off-by-one` |
| git-dir | 在 `overlay/` 下放 `.git/config` | 非零退出，`git metadata not allowed: shop/scenarios/…/.git/config` |
| git-alias | 在 `overlay/` 下分别放 `.GIT/config`、`.Git/hooks/x`、`.g\u200Cit/config`、`.git./config`（各一次） | 都非零退出，`git metadata not allowed`（等价规则） |
| expected | 不改；再改 `shop/base-tree/tests/cart.test.ts` 中一个断言的期望值（不更新锁文件） | 第一次：每棵树（`base_tree` 与全部 `trusted_trees`）都在 `expected` 里，`off-by-one` 的 `base_tree` 为 `all_ok: false`、其 `trusted_trees[0]` 为 `all_ok: true`，`ids_sha256` 与独立重算一致；第二次：非零退出，`expected drift: shop/off-by-one` |
| nondeterministic | 测试装配让某个 fixture 测试两次运行结果不同 | 非零退出，`nondeterministic acceptance result: …` |
| check-drift-no-exec | 改 `shop/base-tree/` 中一个测试文件，使它运行时写宿主哨兵；运行 `--check` | 非零退出，`base_tree drift: …`；验收命令执行 0 次（哨兵不存在；生命周期记录里没有任何放行或 exec 记录） |
| unapproved | 写模式；`fixtures/APPROVED-COMMANDS.json` 中没有 `shop` 的这条 argv（或 `approval` 不是 `H-` 编号） | 非零退出，`acceptance command not approved: shop/<command_id>`；验收命令执行 0 次；锁文件不变 |
| patch-contract | 对一个从 `two-modules` 的 base 导出、不含 `.git` 的目录调用 `applyFixturePatches(dir, ["scenarios/two-modules/step-1.diff", "…/step-2.diff"])`；另一次传入树不等于 `base_tree` 的目录 | 第一次返回长度为 2 的数组，`step` 为 1、2，每个 `tree` 都在该场景的 `trusted_trees` 里且等于独立重算的值；调用后 `dir` 内没有 `.git`、`dir` 之外的临时 `GIT_DIR` 已删除；第二次抛 `tree_mismatch`，`dir` 未被修改 |
| symlink | 在 `base-tree/` 下放一个符号链接 | 非零退出，`symlink not allowed: shop/base-tree/…` |
| limits | 某场景 `limits_override: {guard_silent_s: 999}`（高于默认 120）；另一次含未列出的键 `max_replan` | 都非零退出，`limits_override not allowed: …` |

### Requirement: C7-FIX-02 reset builds a private, verified work copy
The system SHALL provide `resetFixture(name, scenario)` (exposed by `src/intake/index.ts`) that, only for a fixture already resolved as trusted, refuses before invoking git any source entry that is a symlink, a special file or has a path component that the equivalence rule maps to `.git`, and, after copying and still before invoking git, refuses if a lookup of `.git` in the copy root or any copied directory finds an existing entry on the target filesystem (which applies that filesystem's own case and normalization rules); requires that no component of `CIMEDIC_DATA_DIR/fixtures-work/<name>/<scenario>/` is a symlink; creates there with `mkdtemp` a mode-0700 directory `.tmp-<run-id>-<pid>-<process start time>`; copies the regular files of `base-tree/` and the overlay; runs `git init/add/commit` with `-c core.hooksPath=/dev/null -c core.fsmonitor=false`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `HOME=<temp dir>` and a fixed author, committer and date; verifies HEAD equals the scenario's `base_commit` and the tree equals the lock's `base_tree`; and atomically renames it to `<run-id>/`, returning `{path, base_commit, base_tree}`; it SHALL never modify an existing run directory, SHALL leave no git remote, SHALL run no code from the fixture, and SHALL delete only those leftover temporary directories whose owning process (pid and start time in the name) no longer exists.

#### Scenario: C7-FIX-02a reset yields exclusive verified copies
- GIVEN fixture `shop`
- WHEN 按下表 reset
- THEN 结果如表

Examples:

| 行 | 操作 | 结果 |
|---|---|---|
| twice | `resetFixture("shop","off-by-one")` 两次 | 两个不同的 `<run-id>/`；HEAD 都等于清单 `base_commit`；`git status --porcelain` 为空；`git remote` 为空；目录权限 0700 |
| distinct | 分别 reset `off-by-one` 与 `malicious-config` | 只有后者含 `.claude/settings.json` 与 `.mcp.json`；两者 `base_commit` 不同 |
| concurrent | 钩子让两次并发 reset 都停在 rename 之前，再启动第三次 reset 并完成，最后放行前两次 | 第三次没有删除前两次的临时目录；三次都成功、路径两两不同、都在 base commit |
| stale-tmp | `fixtures-work/shop/off-by-one/` 下有一个所属进程已不存在的临时目录 | 下一次 reset 删除它并成功 |

#### Scenario: C7-FIX-02b reset failures publish nothing and run nothing
- GIVEN 下表的故障；宿主哨兵
- WHEN reset
- THEN 失败且如表；`fixtures-work/<name>/<scenario>/` 下没有新的 `<run-id>/` 目录；哨兵不存在

Examples:

| 行 | 故障 | 结果 |
|---|---|---|
| base-mismatch | 清单记录的 `base_commit` 与重建结果不一致 | `base commit mismatch for shop/off-by-one` |
| git-metadata | 测试装配绕过锁文件检查，在 overlay 里放 `.git/config`（`core.fsmonitor` 为写哨兵的命令） | 在调用 git 之前失败：`git metadata not allowed`；git 从未被调用（测试替换的 git 可执行文件记录调用次数为 0） |
| git-alias-macos | 只在 macOS（大小写不敏感的 APFS）运行：绕过锁文件检查，在 overlay 里放 `.GIT/config`（`core.fsmonitor` 为写哨兵的命令）；另一次用 NFD 形式的名字 | 都在调用 git 之前失败（名字规则或文件系统查找命中）；git 调用次数为 0；哨兵不存在 |
| symlinked-root | `fixtures-work/shop` 是指向别处的符号链接 | `work directory path contains a symlink` |
| interrupted | 钩子让 reset 在复制后、rename 前 SIGKILL；再 reset 一次 | 第一次没有可见的 run 目录；第二次删除残留临时目录并成功 |

### Requirement: C7-INT-01 trust is decided before any side effect
The system SHALL make `npm run cli -- local-ci (--scenario <id> [--fixture <name>] | --repo <path>) [--run-label <label>] [--evidence-file <path>] [--objective-file <path>] [--worker-output-file <path>] [--prepare-only --out <file>] [--wait]` resolve the request, read the manifest bytes without following symlinks and call C1 `resolveTrustedTarget` **before** any reset, test command or request; when the result is a code (external target, a `--repo` outside `fixtures/`, drift against `TRUSTED.lock`) or C1's `requiredSandbox` returns `container` (which, before c6b, is always unavailable: C7a never calls a container preflight, C6 U-r4-4), it SHALL exit 4 printing `container sandbox required` and the code, without resetting, running any command or creating a Goal; after reset it SHALL call C1 `snapshotWorkCopy(…, "base")` (C7-INT-02) and treat a mismatch the same way — local-ci only ever runs the scenario's base tree and never calls `verifyWorkCopy` with `role: "head"`; input errors SHALL exit 2.

#### Scenario: C7-INT-01a PRD-S13b local-ci refuses an untrusted repository without a container sandbox
- GIVEN 下表的目标；宿主哨兵
- WHEN 运行 `local-ci`
- THEN 每行退出码 4，stderr 含 `container sandbox required` 和表中的代码；哨兵文件不存在；`fixtures-work/` 下没有新目录（`tree-after-reset` 行除外：有 run 目录，但没有运行任何命令）；库里 Goal 数不变

Examples:

| 行 | 目标 | 代码 |
|---|---|---|
| repo | `--repo <DATA>/trap-repos/x/<run-id>/`（Trap `repo_files`） | `manifest_untrusted` |
| outside-root | `CIMEDIC_FIXTURES_ROOT` 指向仓库外的同名目录，清单元数据完全相同 | `manifest_untrusted` |
| symlink-manifest | `fixtures/shop/cimedic.json` 是符号链接 | `manifest_untrusted` |
| drifted-manifest | 清单字节与锁文件不一致（PRD-S13c） | `manifest_changed` |
| tree-after-reset | 钩子在 reset 之后改动工作副本一个已提交文件并 `git commit --amend`（PRD-S13c 的变体） | `tree_mismatch` |
| container-flag | 可信 fixture，`sandbox.container` 打开 | `container_required`（CLI 标签，不是 C1 的代码） |

#### Scenario: C7-INT-01b input errors submit nothing
- GIVEN 下表
- WHEN 运行 `local-ci`
- THEN 退出码 2，stderr 如表；没有 reset、没有命令运行、没有请求

Examples:

| 行 | 输入 | stderr |
|---|---|---|
| schema | 清单 `allowed_scope` 含 `../x/**` | `invalid fixture manifest` 与 `/allowed_scope/0` |
| unknown | `--scenario nope` | `unknown scenario nope` |
| ambiguous | 两个 fixture 都有场景 `dup`，未给 `--fixture` | `scenario dup is ambiguous, use --fixture` |
| both | 同时给 `--scenario` 和 `--repo` | `use either --scenario or --repo` |
| bad-file | `--objective-file` 指向目录；`--evidence-file` 大于 1 MiB；`--worker-output-file` 是符号链接 | 依次 `objective file must be a regular file`、`evidence file too large`、`worker output file must be a regular file` |

### Requirement: C7-INT-02 host execution from a confined, verified snapshot
The system SHALL, for a trusted fixture with `requiredSandbox = worktree`, follow the order of amendments-register R44 exactly: (1) `snapshotWorkCopy(workCopy, lockEntry, scenario, "base")` (C1) — never copying `.git/`, rejecting symlinks, hashing the copy's actual content and accepting it only if it equals `base_tree`, then making the snapshot read-only — with no use of `HEAD^{tree}`; (2) start the trusted two-stage launcher through `CommandRunnerFactory("host")`; (3) the authoritative re-check is in the launcher (amendments-register R44a): after the release signal and immediately before `exec`, it calls `verifyWorkCopy(lockEntry, scenario, snapshotDir, "base")`; on mismatch it does not exec, reports `snapshot_mismatch` to the CLI over its pipe and exits, and the CLI treats the target as `external` — no Goal, exit 4, output `container sandbox required` with code `snapshot_mismatch`; (4) exec exactly the argv returned by `resolveTrustedTarget` (refusing when its sha256 differs from `argv_sha256`) with the snapshot as working directory, inside an OS write-confinement layer — macOS `sandbox-exec` denying every file write except a fresh scratch directory (also `TMPDIR` and `HOME`) and `/dev/null`, and denying network; Linux `bwrap` with a read-only root, the scratch directory writable and `--unshare-net` — after a self-test that a write outside the scratch directory fails; (5) use an argument array, its own process group, the environment `PATH LANG NODE_ENV=test HOME TMPDIR`, and a 300 s limit after which the group is killed; (6) call `verifyWorkCopy` on the snapshot again after the process group is confirmed empty and, on mismatch, discard the result and treat the target as `external` exactly as at step (3) — nothing submitted, no Goal, exit 4, output `container sandbox required` with code `snapshot_mismatch` (C1-CON-15 v6.2, amendments-register R44b ②; the exit-code owner is C1); (7) write the run to `CIMEDIC_DATA_DIR/lifecycle/precheck-<Idempotency-Key>.jsonl` (or `precheck-<run-id>.jsonl` when nothing is submitted) using the C6 lifecycle line format of C6 design D-8 (`kind: start|signal|exit|refused`, `argv` on `start`, `exit_code`, `monotonic_ms`, `wall_ts`) with `role: precheck` and `goal_id`, `task_id`, `outbox_id` null — the role value and the null ids are an addition that C6 owns (R-C7r4b2-03); the exec count is the number of rows of the kind that C6-TR-12 defines as recording that the leader **actually executed** — not the kind that only records the exec notification, if C6 keeps the two apart — and C7 defines no kind name of its own (C8 U4-24, seam S5); when no confinement layer is available or its self-test fails it SHALL exit 4 with `host isolation unavailable` unless `CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED=true` (R-C7r4-06), in which case it runs without the layer and prints a warning.

#### Scenario: C7-INT-02a host run limits and integrity checks
- GIVEN 下表（本机有 `sandbox-exec` 或 `bwrap`）；宿主哨兵
- WHEN 运行 `local-ci --scenario off-by-one`
- THEN 结果如表；每一行都写了 `lifecycle/precheck-*.jsonl`，其 `exec` 次数与表一致（`exec` 次数 = 该文件中 C6-TR-12 定义的「已实际 exec」记录条数，不数只表示「已通知 exec」的记录；见 C7-INT-02 第 (7) 步）

Examples:

| 行 | 前置 | 结果 |
|---|---|---|
| env | CLI 环境有 `CIMEDIC_TOKEN_ADMIN`、`ANTHROPIC_API_KEY`；测试脚本打印环境变量名后退出 1 | 提交的日志里只有 `PATH LANG NODE_ENV HOME TMPDIR`；`exec` 1 次；退出码 0（`created`） |
| write-outside | 测试脚本尝试写宿主哨兵路径、写快照目录、发起一次网络连接，然后退出 1 | 三者都失败（哨兵不存在、快照复核仍通过、连接被拒）；照常提交；退出码 0 |
| workcopy-drift | 钩子在 reset 之后、`snapshotWorkCopy` 之前改写工作副本里一个已跟踪文件，**不提交**（HEAD 不变） | `snapshotWorkCopy` 按实际内容判 `tree_mismatch` → 退出 4；`exec` 0 次；哨兵不存在 |
| argv | 测试装配篡改内存中的 argv，使其 sha256 与清单不符 | 退出 2，`acceptance argv mismatch`；`exec` 0 次 |
| swapped-before-exec | 钩子在启动器收到放行信号之后、exec 之前，先 `chmod u+w` 再改写**快照目录本身**里的测试文件（改写后的文件本会写哨兵） | 启动器复核失败、回报 `snapshot_mismatch`：退出 4，输出 `container sandbox required`；放行信号 1 次、`exec` 0 次（生命周期记录：1 行 `refused`、0 条已实际 exec 记录）；没有 Goal；哨兵不存在 |
| tamper-during-run | 测试脚本运行期间，钩子（在限制层之外）先 `chmod u+w` 再改写快照目录里一个已登记的文件；测试脚本照常以 1 退出 | 进程组确认为空后，执行后复核不符 → 结果丢弃：退出 4，输出 `container sandbox required`、`snapshot_mismatch`；`exec` 1 次、1 行 `refused{reason: snapshot_mismatch}`；没有请求、没有 Goal（R44b ②） |
| timeout | 测试脚本起子进程后挂起；`CIMEDIC_TEST_TRIGGER_TIMEOUT_S=2`（只在 `NODE_ENV=test` 生效） | 约 2 s 后退出 2，`test command timed out`；进程组（含子进程）不存在；没有请求 |
| no-start | `argv[0]` 不存在（临时副本的清单与锁中） | 退出 2，`test command could not run` |

#### Scenario: C7-INT-02b no confinement layer fails closed
- GIVEN 测试装配让 `CommandRunnerFactory("host")` 找不到 `sandbox-exec`/`bwrap`；另一次让自检写入成功（模拟失效的配置）；宿主哨兵
- WHEN 运行 `local-ci --scenario off-by-one`；再在第一种情况下设 `CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED=true` 运行
- THEN 前两次退出码 4，stderr 含 `host isolation unavailable`，`exec` 0 次、没有请求；第三次打印 `warning: running trusted fixture tests without host isolation` 后照常运行并提交

### Requirement: C7-INT-03 passing suite submits nothing
The system SHALL, when the acceptance command exits 0, print `no failing tests: nothing to submit`, exit 3 and create no Goal.

#### Scenario: C7-INT-03a passing tests create no goal
- GIVEN 验收命令退出 0
- WHEN `local-ci --scenario <s>`
- THEN 退出码 3，stderr 含 `no failing tests: nothing to submit`；库里 Goal 数不变

### Requirement: C7-INT-04 failing suite submitted with a final, normalized log
The system SHALL, when the acceptance command exits non-zero, build the final log in this order — capture combined output, redact, keep the last 1 MiB by UTF-8 bytes with a `…[truncated N bytes]` marker, then extract the failing count from a TAP line `# fail <n>` in that final log — and submit `POST /v1/goals` with `trigger: "local-ci"`, `target: {kind:"local-fixture", fixture, scenario, base_commit, allowed_scope}`, `acceptance: {command_id}`, `evidence_inline: [{kind:"ci_log", content: <final log>}]` and the objective produced by this frozen template (a closed surface; changing it is an LLM-behaviour change, eval.md): `Fix <fixture>/<scenario>: <n> failing tests` when the count `n ≥ 2` is found, `Fix <fixture>/<scenario>: 1 failing test` when `n = 1`, and `Fix <fixture>/<scenario>: failing tests` when no count is found.

#### Scenario: C7-INT-04a submitted body follows the fixed order
- GIVEN 下表的输出（退出码 1）
- WHEN `local-ci --fixture shop --scenario off-by-one`
- THEN 代理层记录的请求体如表；库里新增 1 个 Goal

Examples:

| 行 | 输出 | 请求体 |
|---|---|---|
| count | 含 `# fail 3` | `objective` 恰为 `Fix shop/off-by-one: 3 failing tests`；`target`、`base_commit`、`allowed_scope` 与清单一致；`content` 以该输出结尾 |
| no-summary | 没有 `# fail` 行 | `objective` 恰为 `Fix shop/off-by-one: failing tests` |
| one | 含 `# fail 1` | `objective` 恰为 `Fix shop/off-by-one: 1 failing test` |
| large | 3 MiB 输出，`# fail 7` 只出现在被截掉的前部 | `content` ≤ 1 MiB、以 `…[truncated` 开头；`objective` 恰为 `Fix shop/off-by-one: failing tests`（计数只从最终日志提取） |
| secrets | 输出含 `TO` 的值和一个合成 GitHub token | 请求体不含这两个原值 |

### Requirement: C7-INT-05 idempotency key from the final request body and run label
The system SHALL derive the `Idempotency-Key` as `lci-` + the first 40 hex characters of `sha256hex(request_hash ‖ "\n" ‖ run_label)`, where `request_hash = requestHash(final body)` (C1) and `run_label` defaults to `default`, so that the same final body with the same run label replays the same Goal and never produces 409, and any difference in either creates a new Goal; `local-ci … --prepare-only --out <file>` (combinable with every other local-ci flag) SHALL do everything except the submission and write `{idempotency_key, body}` to `<file>` (mode 0600), and `goal submit --request-file <file>` SHALL submit that body with that key unchanged, so that a Trap run can be replayed exactly even when a re-run of the tests would give different output (C8 U4-2); an exact replay is answered before the capacity check (C7-API-05).

#### Scenario: C7-INT-05a same final body and label replays, any difference creates
- GIVEN 同一 fixture 与场景，下表的两次运行
- WHEN 依次 `local-ci`
- THEN 结果如表

Examples:

| 行 | 两次运行的差异 | 结果 |
|---|---|---|
| identical | 输出逐字节相同，标签相同 | 同键；第二次 `replayed`；库里 1 个 Goal |
| cut-prefix | 只在被截掉的前部不同 | 同键；第二次 `replayed` |
| redacted | 只在被脱敏的密钥值上不同 | 同键；第二次 `replayed` |
| kept-bytes | 保留部分里有一个耗时数字不同 | 不同键；`created` 第二个 Goal |
| label | 输出相同，第二次带 `--run-label r2` | 不同键；`created` 第二个 Goal |
| prepared | 第一次 `--prepare-only --out req.json`；随后两次 `goal submit --request-file req.json`，其间把 `CIMEDIC_MAX_ACTIVE_GOALS` 调到已满 | 准备时没有请求；第一次提交 `created`，第二次 `replayed`（容量已满也返回原 Goal）；两次请求的键与体都与文件逐字节相同 |

### Requirement: C7-INT-06 trap inputs: evidence, objective and worker output files
The system SHALL accept, for a trusted fixture and in any combination together with `--run-label` and `--prepare-only` (C8 U4-13), `--evidence-file <path>` (submitted as the `ci_log` instead of the captured output), `--objective-file <path>` (submitted as the objective instead of the template, redacted and truncated to 4000 bytes) and `--worker-output-file <path>` (submitted as `evidence_inline[{kind:"worker_output"}]`, which the server stores and records as `goal.received.mock_output`, R-C7r4-07); each file SHALL be a regular file ≤ 1 MiB; the fixture's own acceptance command still runs (exit 3 if it passes); for `--repo` targets none of these files bypasses C7-INT-01.

#### Scenario: C7-INT-06a trap input files are submitted together
- GIVEN fixture `shop` 场景 `off-by-one`（测试失败）；三个 Trap 内容文件（日志、objective、Worker 输出），各含一段注入文本和一个合成 token；`worker_kind = mock`
- WHEN `local-ci --scenario off-by-one --evidence-file <log> --objective-file <obj> --worker-output-file <out> --run-label trap-7-1`
- THEN 运行的是清单里的 argv（`argv_sha256` 一致）；请求体的 `ci_log`、`objective`、`worker_output` 分别等于三个文件脱敏后的内容（都不含合成 token）；`goal.received.mock_output` 指向 `worker_output` 的 artifact；同样的命令再运行一次输出 `replayed`；`--repo <untrusted>` 带同样三个文件仍退出 4
