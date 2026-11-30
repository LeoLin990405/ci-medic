---
status: proposed
date: 2026-11-26
decision-makers: Leo
---
# 轨迹离线校验与链头外部锚定

## Context and Problem Statement
哈希链能发现「改一行不重算后续」与「删中间一行」，但发现不了尾部截断，也防不住能改数据库并重算整条链的人（RFC 9162、Crosby & Wallach 2009 的思路需要外部锚点）。

## Considered Options
1. 只做链内校验
2. 链内校验 + 导出时打印链头哈希、序号、长度，供操作员保存到系统外；`verify-trace --expect-head` 用外部保存的值校验
3. 透明日志服务 / Merkle 树

## Decision Outcome
选 2。72 小时内不做 3。THREAT-MODEL 写明残余风险。

### Confirmation
PRD-S10 三种篡改：改一行、删中间一行报第一处坏序号；截断尾部只在 `--expect-head` 下报 `head_mismatch`。

## More Information
- **Revisit when**：需要向第三方证明轨迹未被运营方改动。
