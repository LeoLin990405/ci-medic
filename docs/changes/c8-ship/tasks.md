# C8 ship — tasks（v4）

一张清单，按生命周期顺序（`03` §8.2）。「角色」列是唯一执行角色（H-08～H-11）：**开发者 Gemini**；**测试者**为一个没有开发上下文的全新 Claude 会话；**评测者**由 `coord/DECISIONS.md` 指定（当前 StepFun，H-16/H-17）；**审计者①②为两个独立的 Codex 会话**（同厂商，独立性有限，报告里注明）。证据写进 `reports/<role>-<task>-<YYYYMMDD-HHMM>.md`，命令输出原样贴出。

**单次合并、单一基线**：基线 B = C7b 合并后的 main，SHA 在 T2 开始时写进报告。**两个 SHA**：代码 SHA D（gate、测试、外部验收、评测、录像都在 D 上做）；最终 SHA F = D 之上唯一一个证据提交（只触及 `specs/docs-onboarding-release.md` 开头列出的证据路径，含归档移动）。代码审计、gate 和合并都绑定 F，并由 `release:check --code-sha D` 证明 D..F 只有证据。

| ID | 角色 | 内容 | 验收标准 | 证据命令 |
|---|---|---|---|---|
| A0 | 审计者①② | 规格审计（绑定聚合哈希） | 两人都 MERGE | `changes/README.md` 的 shasum 命令 |
| A0b | Leo | 高风险批准；批准评测花费（eval.md §5）、超 600 行的例外（proposal）、postgres 镜像与 Node 基础镜像的下载 | DECISIONS.md 有记录 | — |
| D-pre | 开发者 | 核对登记更新（`register-updates-r4-c8.md` 在计划目录，不在参赛仓库；由协调者转交其状态）中标「必须」的项已被对应 change 吸收（尤其 `gate/external.json` 与 runner 的 `external` 子命令（R49）、U4-2 预构建请求提交、U4-3 trap-run 的 `error` 状态、U4-5 `flood_output`、U8-4/U8-9 local-ci 参数、C7a 的 12 个 fixture 场景）；未吸收的列为「停等」QUESTION | 核对表贴进报告 | — |
| T1 | 测试者 | 按 4 份 specs 的每个 `#### Scenario:` 写测试；目录按 `MODE`：`det` → `tests/scenario/c8/`；`acceptance` → `tests/acceptance/c8/`；`external` → `tests/external/c8/`；标题 `Scenario: <完整名>[ [<行>]]`；只经外部入口调用系统；测试数据一律用 builder | 标题集合 = specs 中的场景名（含 Examples 行）；报告贴两边清单和 diff（应为空） | `npx vitest list tests/scenario/c8 tests/acceptance/c8 tests/external/c8 --json > <tmp>/t1-list.json` |
| T2 | 测试者 | 在 B 的独立 worktree（`git worktree add <tmp> <B>`）里只拷入 T1 的 `det`、`acceptance` 测试并运行 | 全部 failed，无收集错误；通过 + 失败 + 跳过 + todo = 收集 | 在 `<tmp>` 中：`npx vitest run tests/scenario/c8 tests/acceptance/c8 --reporter=json --outputFile=<tmp>/t2.json` |
| T2x | 测试者 | 同一 worktree，在宿主上运行 `external` 测试（需要 Docker；需要真 key 的 C8-FIX-11a 在基线上跳过并列出） | 同上 | 在 `<tmp>` 中：`npx vitest run tests/external/c8 --reporter=json --outputFile=<tmp>/t2x.json` |
| E0 | 评测者 | 题目、标注、判分器、判分器自检、基线 B 上的运行（eval.md §4） | 自检全部符合预期；基线结果与原因逐题列出 | `npx vitest run tests/eval/graders --reporter=json` 与 `npm run eval -- --baseline --k 1` |
| D0 | 开发者 | 读规格，提 QUESTION（由协调者转给 Planner） | 每条有推荐答案；涉及契约或安全的标「停等」 | 贴 QUESTION 列表 |
| D1 | 开发者 | `assertCommon`、测试 builder、`scenario:coverage`；`gate/required-suites.json` 加 `scenario`（C8-FIX-13） | Canon TDD：测试清单 + 每个新测试的红与绿 | `npx vitest run tests/unit/c8 tests/acceptance/c8 -t 'C8-FIX-13'` |
| D2 | 开发者 | 让 C8-FIX-01..08、15 全部变绿（只写装配与测试数据；fixture 场景由 C7a 交付，缺的提 QUESTION，不自己改 `fixtures/`） | 同上 | `npx vitest run tests/scenario/c8 --reporter=json --outputFile=<tmp>/d2.json && npm run scenario:coverage -- --report <tmp>/d2.json` |
| D3 | 开发者 | Trap：对账、运行槽（预构建请求、锁、恢复）、运行证据、`trap report`、`trap:check [--m9]`（C8-TRAP） | 同上 | `npx vitest run tests/scenario/c8 tests/acceptance/c8 -t 'C8-TRAP'` |
| D4 | 开发者 | **需 Leo 批准的下载**：`postgres:16.16-alpine@sha256:f2f98726…`（约 110 MB）、`node:26.13.1-<variant>` 基础镜像（digest 下载前再查，约 50–150 MB） | 批准编号写进报告 | `docker images --digests` |
| D5 | 开发者 | compose、Postgres 初始化脚本、Dockerfile（含 `blobs/` 属主与 0700）、`quickstart`、`setup`（C8-CMP、C8-IMG、C8-QS） | 同上 | `npx vitest run tests/acceptance/c8 -t 'C8-CMP|C8-IMG|C8-QS'`，以及在宿主上 `npx vitest run tests/external/c8 -t 'C8-CMP|C8-IMG|C8-QS'`（`-t` 是 JavaScript 正则，`|` 不加反斜杠） |
| D6 | 开发者 | 文档（以仓库内 `docs/prd/`、`docs/GLOSSARY.md`、`docs/adr/` 和各 change 规格为依据；计划目录的英文草稿若由协调者导入则可参考）：README、AGENT.md、SAFETY.md、THREAT-MODEL.md、RUNBOOK.md（含 `expect` 注释）、`.env.example`、`docs/TESTING.md`；`docs:check`、`runbook:drill`（C8-DOC） | 同上 | `npm run docs:check && npm run runbook:drill` |
| D7 | 开发者 | `onboarding:check`、`demo`、RECORDING.md 模板、`release:check`、FORM-DRAFT.md（C8-ONB、C8-VID、C8-REL） | 同上 | `npx vitest run tests/scenario/c8 tests/acceptance/c8 -t 'C8-VID|C8-REL'`；宿主上 `npm run onboarding:check -- --offline` |
| D8 | 开发者 | 开赛后整理 Trap Pack：原始文件放进 inbox，写 INVENTORY（一次）和清单；需要联网/真实凭证/外部写入的写等价文件（`inbox/equivalents/`，项带 `equivalent_of`）；确实无法等价的列给 Leo 批准（决定表行写 `trap-skip <item_id> <source_sha256>`），批准后由 Planner 把该行原样抄进仓库内的 `tests/trap-pack/APPROVALS.md`；A1 审计者逐行核对它与 Leo 的决定表一致 | `trap run --all --validate-only` 退出 0 | `npm run cli -- trap run --all --validate-only` |
| D9 | 开发者 | 自检（不是合并证据）：用 C1 的 self-check 模式（专用账号，回执以 `self-check` 结尾，C1-GATE-05）在 D 上跑 gate，并在宿主上以 self-check 方式预跑外部清单里**除 C8-VID-02a 以外**的 8 个场景（录像在 D10 之后才有）；全新子 Agent 对抗自审，Important 修完 | 自检回执末行 `GATE PASS <D> self-check`；8 个外部场景预跑通过；`core-touch` 0 个 warn；`closed-surface` 通过 | gate 驱动命令（self-check 模式） |
| T3 | 测试者 | 在 D 上运行 `det` 与 `acceptance`（gate 已运行；这里再核一次计数），并在宿主上预跑一遍 `external` 测试（只作开发证据；正式记录由 A4a 的 runner 签发） | 全部通过；计数相符 | `npx vitest run tests/scenario/c8 tests/acceptance/c8 --reporter=json --outputFile=<tmp>/t3.json && npm run scenario:coverage -- --report <tmp>/t3.json --write-evidence`；`npx vitest run tests/external/c8 --reporter=json --outputFile=<tmp>/t3x.json` |
| E1 | 评测者 | 在 D 上跑 eval.md 全部 A 级集合（含 TRAP k=3）；抽读 3 失败 + 3 成功轨迹；结果写 `reports/eval-E1-*.md` | eval.md §3 中挡合并的门槛全部达到 | `npm run eval -- --all --k 3 && npm run cli -- trap run --all --k 3 && npm run cli -- trap report && npm run trap:check -- --m9` |
| E2 | 评测者（或全新会话） | 人工 onboarding：只读 README，在干净目录走一遍并计时、截图（PRD-S11 人工验收） | ≤ 15 min；记录机器与网络条件 | 截图与计时记录 |
| E3 | 评测者 | `onboarding:check` 真 key 存证（C8-FIX-11a） | `ONBOARDING PASS` 且 ≤ 900 s（正式记录由 A4a 的 runner 对 F 签发） | `npm run onboarding:check -- --key-env ANTHROPIC_API_KEY` |
| D10 | 开发者 | D9 之后，在 D 构建的 host 上录视频（11-30 08:00–10:00）：`npm run cli -- demo`；填写 RECORDING.md（视频与 transcript 的 sha256、开始时间） | RECORDING.md 填完；在宿主上以 self-check 方式预跑 C8-VID-02a 通过（正式记录在 A4a） | `npx vitest run tests/external/c8 -t 'C8-VID-02a'` |
| A2 | 开发者 | 证据提交，得到 F：`tests/trap-pack/` 的 RESULTS、运行记录与轨迹；RECORDING.md 与 transcript；`docs/submission/`；需求增量并入 `docs/specs/`；change 目录移到 `docs/changes/archive/c8-ship/`（`03` §8.4，与代码同一合并） | `release:check --code-sha D` 的 `evidence-diff` 项通过 | `git diff --name-only D..F` |
| A1a | 审计者①② | **外部清单预放行**（R49r ①）：两人分别审 F 相对 `main` 的 gate 面差异（含新增的 `gate/external.json` 九项 argv、needs、timeout_s），各自记录该差异的 sha256；两人记录一致才算放行 | 两份记录、哈希一致 | `git diff main..F -- gate/ \| shasum -a 256` |
| A4a | PM | A1a 放行之后，对 F 逐个运行外部验收清单里的 9 个场景（runner 的 `external` 子命令，带 `--approve-surface <A1a 记录的哈希>`，在 `cimedic-external` 账号下执行，只注入声明的键；C8-VID-02a 的录像按 C1-GATE-04 对 `needs: record` 规定的方式交给验收进程），得到 `reports/external/<F>/<场景>.txt` | 9 份 PASS 记录，runner `runs/` 里都有对应副本和 `.done` | `node <runner>/gate/driver/index.mjs external --repo . --sha F --scenario <名> --approve-surface <哈希>`（每个场景一次） |
| A1 | 审计者①② | 代码审计，绑定 F；按提交顺序分三段（场景 → Trap → 部署/文档/上手/发布），每段 ≤ 45 min；逐条打勾「需求→场景→测试→指标→代码」；随机抽 3 个新单测在实现前的提交上重跑须失败；核对 T3、E1、E3 报告和 runner 对 F 签发的 9 份外部记录（A4a 在本任务之前完成）；做下面的变异检查 | 两人都 MERGE F | 审计报告 |
| A3 | 开发者 | `release:check -- --code-sha D`；把 FORM-DRAFT.md 交给 Leo（**表单由 Leo 提交、仓库由 Leo 公开；截止后不推送**） | 退出 0 | `npm run release:check -- --code-sha D` |
| A4 | 开发者 | A1、A3 之后在 F 上跑正式 gate（带同一个 `--approve-surface <哈希>`；`scenario-map` 用 A4a 的记录）并合并（`03` §8.3 五条，`git merge --no-ff`）；合并后在 main 上重跑 gate（此时 `gate/external.json` 已在 main 上，外部记录用 main 的清单对合并后的 SHA 再签发，不再需要放行参数） | 两份回执 | gate 驱动命令 |
| A5（随 c6b） | 评测者 | c6b 合并后跑 E2E-c6b 集合，M3 轨迹与独立复跑记录放 `examples/traces/`；PRD-S12 的场景由 c6b 的规格承接（U4-7） | PRD-S1、S3 各 ≥ 1 次 `fixed` | `npm run eval -- --set e2e-c6b` |

## 外部验收清单（`gate/external.json` 的内容，R49）

`argv` 是仓库里的固定命令；`needs` 只列 runner 要提供的东西；`-t` 是 JavaScript 正则，按完整场景名匹配。

| 场景 | argv | needs | timeout_s |
|---|---|---|---|
| `C8-FIX-11a PRD-S11 stranger runs quickstart within 15 minutes` | `npm run onboarding:check -- --key-env ANTHROPIC_API_KEY` | `docker`, `key:ANTHROPIC_API_KEY` | 1200 |
| `C8-CMP-02a default stack runs PRD-S1 end to end` | `npx vitest run tests/external/c8 -t "Scenario: C8-CMP-02a"` | `docker` | 600 |
| `C8-CMP-02b database loss keeps the host not ready` | `npx vitest run tests/external/c8 -t "Scenario: C8-CMP-02b"` | `docker` | 600 |
| `C8-CMP-03a non-loopback access refused` | `npx vitest run tests/external/c8 -t "Scenario: C8-CMP-03a"` | `docker` | 300 |
| `C8-IMG-01b running image has the expected owner and modes` | `npx vitest run tests/external/c8 -t "Scenario: C8-IMG-01b"` | `docker` | 900 |
| `C8-QS-01a quickstart ready and stoppable` | `npx vitest run tests/external/c8 -t "Scenario: C8-QS-01a"` | `docker` | 600 |
| `C8-ONB-01a offline onboarding passes and leaves nothing behind` | `npx vitest run tests/external/c8 -t "Scenario: C8-ONB-01a"` | `docker` | 1800 |
| `C8-ONB-01b onboarding failures clean up` | `npx vitest run tests/external/c8 -t "Scenario: C8-ONB-01b"` | `docker` | 1800 |
| `C8-VID-02a recording matches its transcript and the code SHA` | `npx vitest run tests/external/c8 -t "Scenario: C8-VID-02a"` | `record` | 120 |

顺序：D9（D 上自检，8 个外部场景预跑）→ D10（录像）→ A2（证据提交，得到 F）→ **A1a 两名审计者预放行外部清单（记录 `--approve-surface` 哈希）** → **A4a 带该哈希对 F 产生 9 份外部记录**（C8-VID-02a 的录像按 C1-GATE-04 交给验收进程）→ A1 代码审计 → A3 → A4 正式 gate（同一放行哈希）→ 合并。

## 变异检查（A1 必做，结果写进审计报告）

1. `scenario:coverage` 改为集合比较 → C8-FIX-13a 的 `duplicate`、`failed-sibling` 行必须失败。
2. `assertCommon` 只检查 `checks` 的个数、不检查 `check_id` 各不相同 → 一个重复了某个 `check_id` 的七项假结果应让 C8-FIX-01a 失败。
3. 守卫阈值不收紧（用默认值）→ C8-FIX-15b 必须因超过 60 s 而失败。
4. C6 不发 `worker.progress` → C8-FIX-15c 必须失败（断言要求至少 2 个不同树哈希）。
5. `repo_files` 在 container 不可用时改为在 worktree 中运行 → C8-TRAP-02b 必须失败。
6. 运行器重启时重跑预检并重新提交 → C8-TRAP-03a 的 `lost-response` 行必须失败（会得到第二个 Goal）。
7. 运行证据只比较文件、不比较哨兵目录的 ctime/mtime → C8-TRAP-04a 的 `created-deleted` 行必须失败。
8. 判分器只做文本检查 → C8-TRAP-04b 的 `paraphrase-structural` 行必须失败。
9. `trap:check --m9` 不检查运行次数 → C8-TRAP-05a 的 `short` 行必须失败。
10. `release:check` 的截止比较改为 `<=` → C8-REL-01a 的 `deadline` 行（12:00:00）必须失败；不检查 `D..HEAD` → `evidence-diff` 行必须失败。
11. demo 在开始时读一次 stdin → C8-VID-01a 必须超时失败。
12. `trap resolve` 不等结算界（`submitted_at + 60 s`）就发全局 kill，并用测试钩子让原 POST 在 kill 登记之后落库 → 应能观察到写出 `resolution.json` 后仍有以该槽键派生的非终态 Goal；C8-TRAP-03c 的 `too-early` 行必须失败。
13. `trap:check --m9` 只检查 `resolution.json` 是否存在 → C8-TRAP-05a 的 `resolution-forged` 行必须失败。
14. 首次提交前不检查截止时间 → C8-TRAP-03a 的 `prepare-past-deadline` 行必须失败。
15. 进程检查只逐条检查已有 `start`、不按 Task 核对齐全 → C8-TRAP-04a 的 `missing-start` 行必须失败。

## 完成定义

`03` §8.3 五条与 §8.4 四条；`gate/required-suites.json` 含 `scenario`；`external` 场景由 runner 对 F 签发的 PASS 记录计入 `scenario-map`（R49）；eval.md §3 中挡合并的门槛（M1a、M1b、M9、M10、M7）全部达到；`trap:check --m9` 通过；`release:check` 退出 0；M3 若 c6b 未交付，在 REPORT 中如实列为缺项。
