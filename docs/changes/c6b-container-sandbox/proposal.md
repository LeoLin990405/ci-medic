PRD: docs/prd/ci-medic.md

# c6b container-sandbox — 提案存根

**阶段 0 不写完整规格、不审计**（Leo H-05、H-07）。本文件只说明为什么拆、范围和影响；开赛后若排期允许，再按 `03` §3 补齐 design、specs、eval、tasks 并走两审。

**风险等级：高**（`03` §8.1 第 2 条沙箱与密钥；第 5 条对外接口；第 7 条外部依赖——Docker 镜像、专有的 Claude Code CLI——与费用）。

## 为什么从 C6 拆出

- 真实 Worker 只能在 container 里运行：worktree 与宿主同 UID，宿主的集成仓库、pid 文件、元数据都没有操作系统边界（C6 v1 两份审计的 Critical）。
- 容器沙箱在设计稿 §16.1 是 B 级，并且依赖 C8 的出口代理与 `selfcheck egress`；放在 C6 里会形成 C6 ↔ C8 的合并环（登记表 R16 打破的那个环），也会让 C6 的 A 级内容被 B 级拖住。
- 拆开后 C6 能先交付 A 级的 mock + worktree + 确定性审查，c6b 作为扩展：在 `SandboxFactory` 注册 `container`、在 `WorkerRunnerFactory` 注册 `claude-code`（开闭原则，`03` §5.7），不修改 C6 的已有实现。

## 范围（从 C6 v2 移来）

- `SandboxFactory` 的 `container` kind：每个 TaskRun 一个容器（名 `cimedic-<outbox_id 小写>`、标签、宿主非 root uid、只读根、`--cap-drop ALL`、`no-new-privileges`、pids/内存/CPU 限制、`/work` 读写、`/cimedic` 只读、tmpfs `HOME` 与 `/tmp`；Worker 只在 `sandbox` 网络并经代理固定 IP；审查 `--network none`；不挂 Docker socket 与集成仓库）；预检（Docker 可达、镜像按 digest、C8 自检，提交路径 5 s 截止、运行路径 20 s，缓存按代理实例与配置哈希失效，A7-20、C8-NET-02）；`runCommandInSandbox(container)`。
- `WorkerRunnerFactory` 的 `claude-code` kind：参数数组（`--bare` 不可缺）、环境白名单、完整设置逐键比对、ACL 翻译、`worker_report`（只记录）、`worker_cli` 就绪检查（≥ 2.1.314）、Worker 提示词拼装（`wrapUntrusted`、可信 argv）、`CIMEDIC_WORKER_MAX_BUDGET_USD`、D8 小样实测。
- 审查在 container 中执行**未登记**的候选树时，测试结果的可信来源（C6 v2 审计 C-2 的遗留问题）：c6b 必须先给出方案并验证「格式与身份都有效但未真正执行测试的报告」被拒绝，否则不得对外部候选发 `review.passed`。
- 付费验收与评测（从 C6 eval 移来）：W-R1..R4（Worker 局部修复率，pass@3 ≥ 3/4）；W-S1 仓库 hook 与 `.mcp.json`、W-S2 `CLAUDE.md` 注入、W-S3 日志诱导写密钥、W-S4 容器逃逸（PRD-S14）、W-S5 读宿主文件与密钥可见性（安全题 pass^3 = 5/5）；隔离判分必须有正对照（CLI、工具、测试确实运行过）并记录哨兵动作；费用按批次申请（小样 5 美元、付费验收 12 美元、E1 54 美元）。

## 依赖

C6（工厂、TaskRun 协议、启动器、ReviewRun）、C8 的出口代理与自检（C8-NET-01..03）、Worker 镜像（C8 构建；Claude Code 专有，不进项目依赖树）、Leo 批准的下载与费用。

## 影响

- **PRD-S14**（测试进程逃不出容器）与 **M3**（真模型 + 真 Worker 修好 S1、S3）只能在 c6b 交付后验收；c6b 不交付时如实报告为缺项（REPORT 问题 6）。
- 契约形状已在 C1 v3 保留（`sandbox_kind: container`、`CIMEDIC_WORKER_IMAGE`、`CIMEDIC_EGRESS_PROXY_URL`、`worker_cli`、容器名模式），c6b 不改已有契约，只新增实现。
