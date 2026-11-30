PRD: docs/prd/ci-medic.md

# c8b otel-metrics — 提案存根（B 级，后续 change）

**风险等级：高**（`03` §8.1 第 5 条对外接口：新监听器和配置键 `CIMEDIC_METRICS_BIND`；第 7 条新增外部依赖：OpenTelemetry JS 包，Apache-2.0）。

**阶段 0 只写本存根，不写完整规格、不审计**（Leo H-05、H-07）。开赛后在 A 级全部合并且有余力时，按 `03` 的完整流程补齐 design、specs、eval、tasks，再送两审。

## 为什么拆出来

- 设计稿 §16.1 把「OTel 导出」和「`/metrics`」列为 **B 级**（可降级为 console 输出和日志统计），不影响 A 级的任何必交物。
- C8 v1/v2 两轮审计中，OTel 跨宿主的 span 模型、终态后游标推进、无结果事件的命令 span、指标口径占了大量发现（C8 v2：Codex I-8、I-9；Kimi I-5、I-6）。留在 C8 会拖住 A 级交付；拆出后 C8 只依赖 C1 的 Telemetry 端口（console、none）。

## 范围（开赛后补完整规格时以此为起点）

- **OTel 导出**：遥测投影器——在 Scheduler 提交之后读取已提交事件，把「开始事件—结束事件」配对成 span；trace id、span id 由 `goal_id` 和开始事件 id 确定性派生；每个 Goal 恰一个根 span。需要解决的已知问题（来自 C8 v2 审计，原文在 `changes/c8-ship/reports/spec-auditor*-c8-v2-*.md`）：终态之后游标怎么推进；正常重启时已导出的 span 怎么不重放；`stop_worker` 等没有结果事件的命令、被 kill 打断的工具调用怎么关闭 span；`task_id` 属性与设计稿 §10 一致；collector 不可达时丢批、限频告警、不切 console；在 C1 Telemetry 工厂上注册 `otel` kind（开闭原则：扩展，不改 C1）。
- **`/metrics`**：独立 loopback 监听器 `CIMEDIC_METRICS_BIND`（非 loopback 即启动失败 78，C1 已登记该键）；设计稿 §10 的七个指标；需要定义的口径：数据源、时间窗口、重启和多副本下的计数范围、histogram 的比较方法；B 级降级为每 60 s 一条日志快照。
- 依赖登记表 A8-28（C4 的 `onCommitted` 只读钩子），在 c8b 生效。
- OTel 包版本按 `phase0/infra.md` §7：`@opentelemetry/api 1.10.0`、`sdk-node 0.301.2`、`exporter-trace-otlp-http 0.301.2`、`sdk-trace-base 2.12.0`；开工前重新核对。

## 依赖

C8 合并之后（PRD v3 §5）。

## 明确不做

- 在 A 级 change 里预埋 OTel 代码。
- Jaeger、Grafana 等可视化后端。
