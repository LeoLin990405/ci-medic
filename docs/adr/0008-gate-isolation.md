---
status: proposed
date: 2026-11-26
decision-makers: Leo
---
# gate 在临时克隆和最小环境中运行

## Context and Problem Statement
gate 会执行候选提交里的代码（ESLint 配置、测试）。就地运行时，这些代码能读到继承的环境变量（含真实 key），也能改写后续步骤的输入；回执又必须绑定被测 SHA。

## Considered Options
1. 就地运行
2. 临时克隆 + `env -i` 最小环境（v1 规格）——审计判为 Critical：候选仍有宿主用户文件权限，且候选里的 gate 脚本能伪造回执
3. **基线版本的驱动** + 候选步骤在一次性容器里运行 + 每次运行自建一次性 Postgres + 回执脱敏和 gitleaks 扫描后由驱动原子写入

## Decision Outcome
选 3。候选提交里的 gate 脚本和配置只当被测数据，不能控制自己的审计结果；驱动取自 merge-base。C1 首次合并没有基线驱动：由两名审计者逐行审 C1 的驱动并记录其树哈希作为种子（引导规则，REPORT 待定问题）。gate 因此需要 Docker 和按 digest 钉死的 Node、Postgres 镜像（下载需 Leo 批准）。

### Consequences
- 好：候选代码读不到宿主凭证和文件，改不了原工作区和回执。
- 坏：gate 依赖 Docker；容器隔离仍不是 microVM 级别，THREAT-MODEL 写明。

### Confirmation
C1 v2 的 gate 隔离场景：哨兵凭证与宿主路径不可读；原工作区与回执不可写；候选伪造 PASS 被拒；隔离建立失败时拒绝运行。

## More Information
- **Revisit when**：接受外部贡献者 PR，或评委环境普遍无 Docker（届时 gate 只能在作者机器上跑，需另议）。
