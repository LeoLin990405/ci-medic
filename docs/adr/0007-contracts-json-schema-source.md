---
status: proposed
date: 2026-11-26
decision-makers: Leo
---
# 契约以 JSON Schema 为源

## Context and Problem Statement
契约同时服务 TS 代码、pi 工具参数、OpenAPI，且要语言中立（`03` §5.1）。

## Considered Options
1. zod 为源导出 JSON Schema
2. JSON Schema draft 2020-12 为源，json-schema-to-typescript 生成类型，ajv 运行时校验
3. TypeBox 为源

## Decision Outcome
选 2。关键字白名单由自写扫描在 gate 中检查；生成物逐字节比较；`LOCK.json` 以基线为准只增不改；自定义注解 `x-text`/`x-max-bytes` 区分自由文本与结构字段（写入管线只脱敏自由文本，结构字段含密钥即拒绝）。

### Confirmation
C1-CON-11 的五个场景。

## More Information
- **Revisit when**：生成器对判别联合的输出不可用（D 任务小样实测），届时考虑 TypeBox。
