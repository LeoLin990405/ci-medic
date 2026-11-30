# c5-reasoning 冻结后的停等清单（H-18，2026-11-28）
冻结哈希：`767b15f1af6531849c4fc700a91adc42d7255898cfed6b711b95c6780c938ed2`
下面的内容是从最新两份 Critical 复核报告里**原样摘出**的，执行 Agent 没有做取舍。开发者遇到这些条目对应的部分时，不实现，写停等 QUESTION；测试者照现行规格文字写测试，并在报告里标出这些条目。

## 来源：`changes/c5-reasoning/reports/spec-auditor1-codex-c5-r4b-20261127-205237.md`

BLOCK：token 硬上限和 C8 网络故障验收仍未闭合，新版诊断还会把含凭证的原始参数指纹写入轨迹。  

### 未闭合（PARTIAL/OPEN）

| 来源 | 编号 | 结论 | 依据 |
|---|---|---|---|
| 第 4 轮①②、修订任务单 A、上次复核 | C3-01，含沿查的 C-1 | PARTIAL | `design.md:D-10` 与 `C5-BUD-01a over-count-within-guard/over-count-beyond-guard` 已明确余量、2,048 token 保护带、超限后停止及如实结算。`over-count-beyond-guard` 仍允许单轮实耗超过 R。若宿主在结算前崩溃，R24 只能保留原预留，可能少记整轮累计实耗超出 R 的部分，即使最后一次请求本身低于 R。`Q-C5-r4b2-01` 仍待维护者裁决。 |
| 第 4 轮①②沿查、上次复核 | C-2 | PARTIAL | `design.md:INV-R5` 已明确宿主只读取当前 Goal。但 `D-11` 仍回放只经脱敏和截断的助手自由文字。若回复中含可识别的其他 Goal 数据，现有规则不会阻止其进入下一次请求，`C5-RT-02c` 也没有该反例。 |
| 上次复核① | C8 网络故障验收冲突 | PARTIAL | `C5-LLM-01a network-completion-503/network-all-503` 已区分两种注入。`V4b-C5-5` 尚未落入 C8 正文。`C8-FIX-08a network` 仍让所有请求返回 503，`08b` 仍要求第一轮失败四次，而 C5 在三次计数失败后结束，补全为零。`08c` 仍从第 3 个请求起返回 503，也无法让两个正常补全先完成。 |

### 新 Critical

- **原始参数指纹可用于离线验证凭证猜测。** `design.md:D-11`、`C5-GRD-01` 要求把未脱敏参数的无密钥 SHA-256 前 16 位附在预览后。该预览进入 `agent.tool.called.args_preview`，可经 C1 的 `viewer` 事件接口读取。C1 对角色 token 只限定长度和互异性。若低熵凭证出现在结构可预知的参数里，该指纹可帮助验证凭证猜测。`escaped-secret` 只查原文和转义形式，无法发现这个问题。应从净化后的结构生成可见签名。若守卫必须区分被丢弃的内容，应由宿主用受保护的密钥生成作用域内指纹。
- **超支结算后的停止规则与 R31 和 C1 冲突。** `design.md:D-10` 要求报告实际用量、按 `internal_error` 停止，同时写明结算后接着 `budget_exhausted`。R31 和 `C3-SM-03` 第 21 行要求 `adapter_error` 直接进入 `stopped(internal_error)`。`C1-CON-05` 又禁止终态后追加 `budget.exhausted`。应按 `V4b-C5-6` 保留实际用量和 `internal_error`，并在 C3/C4 的超 R 验收中断言只有这一个终态。

## 来源：`changes/c5-reasoning/reports/spec-auditor2-codex-c5-r4b-20261127-205653.md`

BLOCK：token 硬上限仍未闭合，修复又将原始参数的可验证指纹写入审计事件，C8 的网络故障验收也仍与 C5 的计数规则冲突。  

### 未闭合（PARTIAL/OPEN）

| 来源 | 编号 | 结论 | 依据 |
|---|---|---|---|
| 第 4 轮①②、修订单 A、本会话首次复核 | C3-01（含 C-1） | PARTIAL | `design.md:D-10` 增加 `max(512, 10%)` 余量和 2048 token 保护带，并在收到回复后回写实耗、停止后续请求。`C5-BUD-01a[over-count-beyond-guard]` 明确允许实耗超过预留 R。若结算前崩溃，C3 只保留 R，超出部分仍会漏记，与登记表 R8、R24 的保证冲突。`Q-C5-r4b2-01` 仍待 Leo 裁决。 |

### 新 Critical

- **R4b2-C-01｜审计指纹可用于离线验证凭证猜测。** `design.md:D-11` 和 `C5-GRD-01` 要求将原始参数 JCS 的无密钥 SHA-256 前 16 位附进预览。即使正文已脱敏，当参数的其他部分已知时，获准读取事件的 viewer 仍可用该指纹验证对较弱凭证的猜测。C1 对管理员 token 规定了长度，未规定随机性。应从净化后的结构生成公开指纹。若守卫需要区分脱敏后相同的原始调用，可在宿主内部使用带密钥的摘要。`C1-CFG-01`、`C1-CON-09/12`、`C7-TRC-01`。
- **R4b2-C-02｜C5 与 C8 的网络故障场景无法同时满足。** `C5-LLM-01a[network-all-503]` 规定两个接口都失败时，首轮发出 3 次计数请求、0 次补全。`C8-FIX-08a[network]` 仍要求假端点对每个请求返回 503，`C8-FIX-08b[network]` 却要求首轮有 4 次失败请求。`V4b-C5-5` 提出了两种兼容写法，C8 正式规格尚未采用。需在 C8 明确注入模式，并分别断言计数和补全请求数。
