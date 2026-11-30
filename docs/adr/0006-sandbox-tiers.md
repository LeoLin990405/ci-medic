---
status: proposed
date: 2026-11-26
decision-makers: Leo
---
# 沙箱分级：container（主）与 worktree（快速上手）

## Context and Problem Statement
Worker 会在不可信仓库里执行 `npm test`（可运行任意脚本），还要访问 LLM 提供商。需要隔离文件系统、网络、环境变量、时间和工具（设计稿 §4.3、§5.5）。

## Considered Options
1. 只用 worktree（无 `.git` 的导出目录）+ 进程组
2. container：每 Task 一个容器、只挂自己的工作区、非 root、只读根、限资源；`internal: true` 网络 + Squid 出口代理只放行 LLM 域名
3. `--network none` + 宿主侧只转发 LLM 的本地代理
4. microVM（Firecracker 等）

## Decision Outcome
选 2 为主（开关 `sandbox.container`），1 为快速上手，且**只用于仓库自带的 `fixtures/`**；非 fixture 来源必须 container，不可用时停止为 `sandbox_unavailable`，不降级。「worktree」级别实际是**不含 `.git` 的导出目录**而不是 `git worktree`：防止 Worker 植入的 git hook 之后在宿主上被执行（C6 的偏离，见其 proposal）。Worker 与 Review 的测试进程在同一级沙箱，开跑前预检隔离可用。`phase0/infra.md` §1：Squid 镜像按 digest 钉死；Claude Code 读 `HTTPS_PROXY`（官方文档），Codex 待实测。Worker 一律 `--bare`（调研发现：不加会执行仓库里的 `.claude/settings.json` hooks 和 `.mcp.json`）。

### Consequences
- 好：网络和文件系统都被限制。
- 坏：worktree 模式隔离弱（同用户可读其他文件），SAFETY.md 如实写明；DNS 外泄风险待验证。

### Confirmation
容器里 curl 非白名单域名必须失败；`--bare` 下哨兵 hook 不执行（PRD-S12）。

## More Information
- 失败模式：allowlist 做不出来 → 降级到方案 3 或只用 worktree，并在 SAFETY.md 写明（设计稿 §15）。
- **Revisit when**：需要运行真正敌对的代码（考虑 microVM）。
