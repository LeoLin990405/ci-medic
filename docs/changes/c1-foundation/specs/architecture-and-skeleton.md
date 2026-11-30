# C1 specs: repository skeleton, architecture rules, factories, ports（v3）

### Requirement: C1-SKL-01 repository layout and metadata
The system SHALL ship the root files and the bounded-context directories of design §13 — `src/{shared-kernel,orchestration,reasoning,execution,review,audit,intake,control,infra}/`, the composition roots `src/main.ts` (host) and `src/cli-main.ts` (CLI), an `index.ts` public entry in each of the seven business contexts — plus `gate/driver/`, `gate/required-suites.json`, `fixtures/TRUSTED.lock`, an MIT `LICENSE` and an `.agentware.toml` declaring `track = "Developer Workflow"`.

#### Scenario: C1-SKL-01a required files exist with the right metadata
- GIVEN 刚完成 C1 的仓库克隆
- WHEN 测试逐个检查路径是否存在（不依赖 `ls` 的显示规则），并读取 `LICENSE` 第一行和 `.agentware.toml`
- THEN `.agentware.toml README.md AGENT.md SAFETY.md LICENSE .env.example .nvmrc docs/GLOSSARY.md docs/CHARTER.md contracts migrations fixtures/TRUSTED.lock tests gate/driver gate/required-suites.json src/main.ts src/cli-main.ts` 和 9 个上下文目录都存在；7 个业务上下文各有 `index.ts`；`LICENSE` 第一行为 `MIT License`；toml 可解析，含 `track = "Developer Workflow"` 和非空的 `description`（v5，D0 Q-11；比赛表单若用别的键名，在 C8 的 `release:check` 之前改这一处）

### Requirement: C1-SKL-02 pinned dependencies and ignored secrets
The system SHALL pin every dependency and devDependency to an exact version with a committed `package-lock.json`, keep `engines.node` consistent with `.nvmrc` (`26.13.1`), and ignore `.env`, `.env.*` (except `.env.example`), `data/`, `runs/` and `*.sqlite*` in git.

#### Scenario: C1-SKL-02a pinning and ignore rules
- GIVEN 下表各一种情况
- WHEN 运行对应命令
- THEN 结果如表

Examples:（合并 v2 的 SKL-02a、02b、03a）

| 行 | 情况 | 命令 | 结果 |
|---|---|---|---|
| range | 临时副本里一个依赖写成 `^1.2.3` | gate `deps` | 失败，输出含依赖名和 `unpinned` |
| drift | 新增依赖但未更新 lockfile | gate 准备阶段 | 失败 |
| env | 仓库根目录 | `git check-ignore -q .env`；`git check-ignore -q .env.local` | 都退出 0 |
| example | 仓库根目录 | `git check-ignore -q .env.example`；`git ls-files .env.example` | 前者退出 1；后者输出非空 |

### Requirement: C1-SKL-03 public entry stubs make later reds clean
The system SHALL export from `src/orchestration/index.ts` the names of C3's public entry — `Goal` (whose `create` and `rehydrate` throw `NotImplemented: Goal.create` / `NotImplemented: Goal.rehydrate`), the function stubs `step projection allowedTools emergencyStop check scanOverreach detectRunaway mergeBudget deriveId`, and the value-object stubs `Budget Spent` (v5, D0 Q-02; `initialState` and `fold` are not exported) — and from `src/shared-kernel/scope/index.ts` the names `ScopeGlob Scope matches`, each a stub throwing `NotImplemented: <name>` until C3 implements it; the test helper `importOrFail(modulePath, name)` lives in `tests/helpers/` (owned by the tester role) and turns a missing module or export into an in-case failure; other changes add their own stubs as their first commit.

#### Scenario: C1-SKL-03a stubs and importOrFail fail inside the case, as observed by a meta-test
- GIVEN 一个外层元测试：在 `os.tmpdir()` 里生成两个内层测试文件，一个调用 `step(...)`（经 `src/orchestration/index.ts`），另一个调用 `importOrFail("src/execution/index.ts", "runTask")`（该导出不存在），再用 vitest 的程序化接口运行它们
- WHEN 外层元测试运行
- THEN 外层断言：两个内层用例都是 `failed`，错误分别为 `NotImplemented: step` 和 `missing export runTask`，两个内层文件都收集成功；**外层元测试本身通过**（这样它在交付提交上是绿的，符合 C1-GATE-04、06；回应 Kimi r3 I-6）

### Requirement: C1-ARCH-01 layer and context rules
The system SHALL fail `arch` (dependency-cruiser) or `lint` (ESLint) for each violation listed below, and SHALL pass both on the clean skeleton.

#### Scenario: C1-ARCH-01a every rule catches its violation
- GIVEN 临时骨架里分别放入下表的违规文件（每行一次）
- WHEN 运行 `arch` 和 `lint`
- THEN 非零退出，输出含表中规则名和该文件路径

Examples:（合并 v2 的 ARCH-01a～d、02a、02c、03a、03c、04a、05a、05b、06a）

| 行 | 违规文件与写法 | 规则名 |
|---|---|---|
| domain-fs | `src/orchestration/domain/x.ts` 写 `import { readFileSync } from "node:fs"` | `domain-no-io` |
| domain-pkg | `src/execution/domain/x.ts` import 任一 npm 包 | `domain-no-io` |
| domain-globals | `src/review/domain/x.ts` 用 `Date.now()`、`Math.random()`、`fetch()`、`process.env`、`setTimeout`、动态 `import()`（每种一个子用例） | `no-restricted-globals` / `no-restricted-syntax` |
| app-adapter | `src/orchestration/application/x.ts` import `../adapters/y.js` | `app-no-adapters` |
| cross-context | `src/control/adapters/http/x.ts` import `../../../orchestration/domain/policy.js` | `context-public-entry-only` |
| infra-from-context | `src/orchestration/application/x.ts` import `../../infra/store/postgres/index.js` | `no-infra-from-contexts` |
| env | `src/orchestration/application/x.ts` 读 `process.env.FOO` | `no-restricted-properties` |
| third-root | `src/tools-main.ts` 同时 import 两个上下文的适配器 | `composition-roots-only` |
| shared-kernel | `src/shared-kernel/x.ts` import `../orchestration/index.js` | `shared-kernel-leaf` |
| cycle | `src/audit/domain/a.ts` 与 `b.ts` 互相 import | `no-circular` |
| test-in-src | `src/intake/domain/x.test.ts` | `no-tests-in-src` |
| pi | `src/orchestration/application/x.ts` 写 `import type { AgentTool } from "@earendil-works/pi-agent-core"` | `pi-only-in-reasoning-adapter` |
| concrete-adapter | `src/orchestration/application/x.ts` import `../../execution/adapters/worker/mock/runner.js`（绕过工厂 import 具体适配器） | `adapter-only-via-factory` |
| testing-hook | `src/reasoning/adapters/pi/x.ts` import `../../testing.js`（`src/<ctx>/testing.ts` 只能被 `tests/**` import） | `testing-only-from-tests` |
| port-to-adapter | `src/execution/ports/x.ts` import `../adapters/worker/mock/runner.js`；另一个子用例 import `../application/y.js` | `ports-leaf`（v5 恢复 v2 ARCH-01；v6 补 application 子用例） |
| kernel-io | `src/shared-kernel/x.ts` import `node:fs`（另两个子用例：`node:child_process`、`node:net`；`node:crypto` 允许） | `shared-kernel-no-io`（v5，恢复 v2 ARCH-04） |

#### Scenario: C1-ARCH-01b allowed imports pass
- GIVEN 下表各一种写法，以及 C1 交付的干净骨架
- WHEN 运行 `arch` 和 `lint`
- THEN 都退出 0

Examples:（合并 v2 的 ARCH-02b、03b、05c、06b，并消除 v2 中 ARCH-02 与 03b 的矛盾，Codex r3 I-4）

| 行 | 写法 |
|---|---|
| public-entry | `src/control/adapters/http/x.ts` import `../../../orchestration/index.js` |
| cli-root | `src/cli-main.ts` 读 `process.env.CIMEDIC_API_URL`，import `src/control/adapters/cli/index.ts` 和 `src/infra/config/index.ts` |
| pi-adapter | `src/reasoning/adapters/pi/x.ts` import `@earendil-works/pi-agent-core` |
| factory | `src/main.ts` import `src/execution/adapters/worker-runner-factory.ts` |
| skeleton | 骨架本身（每个上下文只有 `index.ts` 和占位类型） |

### Requirement: C1-ARCH-02 factories create every adapter
The system SHALL follow `03` §5.6: every port has a factory `create(kind, config) → port` with an explicit registry (one registration line per kind; duplicate registration fails at start-up; no import-time scanning); unknown kinds fail with `factory_unknown_kind` and invalid config with `factory_invalid_config`, both at start-up with `/readyz` false; requesting `fake` when `NODE_ENV` is not `test` fails with `factory_fake_in_production`; factories do no IO in `create()` (IO happens in the returned object's `start()`), and any object holding a resource is returned together with `dispose()`; and the composition roots SHALL expose a diagnostic command `npm run cimedic -- factories` that prints one line `<port> <kind>` per registered kind, exits 0, reads no secret, does not start the host and works even when the rest of the configuration is invalid (v5, D0 Q-10; C7 may wrap it later without changing the line format). C1 delivers the factory helper and the factories for its own five ports; other changes deliver theirs (amendments-register R9).

#### Scenario: C1-ARCH-02a factory contract
- GIVEN 用 C1 的工厂辅助构造的一个测试工厂（kind：`real`、`fake`），以及 C1 五个端口的真实工厂
- WHEN 按下表调用
- THEN 结果如表；五个端口工厂都通过同一组用例（参数化）

Examples:（新增，`03` §5.6 的工厂契约测试）

| 行 | 调用 | 结果 |
|---|---|---|
| each-kind | 用示例配置 `create` 每个已注册的 kind | 都返回实现了端口接口的对象 |
| invalid | 配置缺必填项 | 抛 `factory_invalid_config`，信息只含字段路径 |
| unknown | `create("nope", …)` | 抛 `factory_unknown_kind` |
| duplicate | 同一个 kind 注册两次 | 启动失败，`factory_duplicate_kind` |
| fake-prod | `NODE_ENV=production` 时 `create("fake", …)` | 抛 `factory_fake_in_production` |
| dispose | 对持有资源的对象调用 `dispose()` | 资源被释放（测试用计数器断言），再次调用无副作用 |
| no-io | 在 `create()` 期间监视网络、文件和子进程调用 | 调用次数为 0 |
| list | 运行 `npm run cimedic -- factories`（另一次环境里缺 `DATABASE_URL`） | 两次都退出 0，每行 `<port> <kind>`，覆盖五个端口的已注册 kind，不含任何配置值 |

### Requirement: C1-PORT-01 C1 ports: fakes, contracts, failure behaviour
The system SHALL ship, for each C1 port (`SecretProvider`, `Clock`, `Flags`, `Telemetry`, `Logger`), a fake under `src/shared-kernel/testing/fakes/` and a contract suite under `tests/contract/ports/` run against both the fake and the real adapter; `Clock` failures SHALL surface as `ClockUnavailable` (never falling back to process time); the `Logger` SHALL never block the caller (bounded queue of 1000 lines, newer lines dropped when full, a `log_dropped{count}` line once output recovers).

#### Scenario: C1-PORT-01a fakes and real adapters pass the same contract
- GIVEN 五个端口的契约套件，参数化为 `[fake]` 和 `[real]`（Clock 的 real 用 C1 提供的 `system-clock-for-tests`；db-time 由 C2 自己的契约测试覆盖）
- WHEN 运行 `vitest run tests/contract/ports`
- THEN 每个用例名出现两次，前缀分别为 `[fake]`、`[real]`，全部通过

#### Scenario: C1-PORT-01b clock and logger failures are bounded and visible
- GIVEN 下表各一种故障
- WHEN 调用方使用端口
- THEN 结果如表

Examples:（合并 v2 的 PORT-01b、01c）

| 行 | 故障 | 结果 |
|---|---|---|
| clock | fake Clock 被设置为抛错 | 调用抛 `ClockUnavailable`；调用方拿不到任何本地进程时间 |
| logger | 输出目标被替换为永不完成的写入，然后连续写 1500 行 | 每次调用 1 ms 内返回；前 1000 行入队，其余丢弃；输出恢复后出现一行 `msg: "log_dropped"`，`detail.count = 500` |
