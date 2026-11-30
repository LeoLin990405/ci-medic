# C2 specs: hash chain

JCS、`payloadSha256`、`eventHash`、`genesisHash` 及其固定向量由 C1 交付（C1-CON-13、C1 design §3），在 C2 的基线上已经通过，不属于 C2 的验收。C2 交付：存储写入时按这些函数计算并持久化，以及 `verifyChain`。

### Requirement: C2-CHAIN-01 stored hashes reproduce the C1 vectors
The system SHALL persist, for every appended event, `payload_sha256`, `prev_hash` and `hash` computed with the C1 shared-kernel functions, so that appending the events of `contracts/testing/hash-vectors.v1.json` with the vectors' IDs and timestamps yields exactly the vectors' hashes, and an independent recomputation of any stored event agrees with the stored values.

#### Scenario: C2-CHAIN-01a stored hashes match vectors and independent recomputation
- GIVEN 下表的输入
- WHEN 经存储写入后读回
- THEN 结果如表

Examples:

| 行 | 输入 | 结果 |
|---|---|---|
| store-vectors | 用测试注入的 `idGen` 与 `clockOverride`，按 `hash-vectors.v1.json` 中每个 Goal 的事件顺序经存储追加 | 库里每个事件的 `payload_sha256`、`prev_hash`、`hash` 与向量逐一相等；`goals.last_hash` 等于向量链尾 |
| stored | 存储写入 20 个各类事件后，测试用**独立实现**（不 import 产品代码）的 JCS + `node:crypto` 复算 | 每个事件三项与库里一致；首个事件 `prev_hash` = genesis |

### Requirement: C2-CHAIN-02 chain verification
The system SHALL provide `verifyChain(goal_id, events, expected_head?) → {ok, length, head, head_seq, first_bad_seq, reason}` in `src/shared-kernel/hash-chain.ts`, with `reason` from C1 `chain_failure` and `first_bad_seq` equal to the `goal_seq` of the first present event that fails a check; with `expected_head`, a chain whose last `goal_seq` or `hash` differs SHALL fail with `head_mismatch`.

#### Scenario: C2-CHAIN-02a verification outcomes
- GIVEN 50 个完好事件，以及下表的修改
- WHEN `verifyChain`
- THEN 结果如表

Examples:

| 行 | 修改 | 结果 |
|---|---|---|
| intact | 无；传同快照链头 | `ok: true, length: 50`，`head` 为第 50 个 hash |
| payload | 改第 17 个事件 payload 一个字符 | `first_bad_seq: 17, reason: payload_mismatch` |
| header | 改第 17 个事件的 `actor` | `first_bad_seq: 17, reason: hash_mismatch` |
| delete | 删掉第 17 个事件 | `first_bad_seq: 18, reason: seq_gap` |
| truncate | 只传 seq 1–47 的 47 条事件；`expected_head = {last_seq: 50, …}` | `reason: head_mismatch`；不传 `expected_head` 时 `ok: true, length: 47` |
| null | 第 17 个事件 `payload: null` | `first_bad_seq: 17, reason: null_payload` |
| genesis | 第 1 个事件 `prev_hash` 改为另一 Goal 的 genesis 值并重算其 hash | `first_bad_seq: 1, reason: genesis_mismatch` |
| prev | 第 17 个事件 `prev_hash` 改为任意值并重算其 hash | `first_bad_seq: 17, reason: prev_mismatch` |

### Requirement: C2-CHAIN-03 what in-database tampering can be detected
The system SHALL let `readSnapshot` + `verifyChain` detect a privileged modification of event rows that does not consistently recompute every later hash, and SHALL let `verifyChain` with an externally saved head detect a modification that does recompute the chain and rewrite `goals.last_hash`; a modification that also rewrites every saved head copy is outside what a same-database chain can detect (THREAT-MODEL known limitation, ADR-0010).

#### Scenario: C2-CHAIN-03a tampering detection boundary
- GIVEN 修改前保存外部链头 H0（`last_seq`、`last_hash`），测试辅助以 owner 角色做下表的修改
- WHEN `readSnapshot(g)` 后分别用 `snapshot.head` 与 H0 调 `verifyChain`
- THEN 结果如表

Examples:

| 行 | 修改 | 用同快照链头 | 用 H0 |
|---|---|---|---|
| one-row | `UPDATE events SET payload = …` 改一行 | `ok: false`，`first_bad_seq` 为被改行 | `ok: false` |
| delete-middle | 删除中间一行 | `ok: false, reason: seq_gap` | `ok: false` |
| truncate | 删除最后 3 行并把 `goals.last_seq/last_hash` 改成新链尾 | `ok: true`（能力边界） | `ok: false, reason: head_mismatch` |
| full-rewrite | 改第 17 行并按公式重算其后所有行，再改 `goals.last_hash` | `ok: true`（能力边界） | `ok: false, reason: head_mismatch` |

### Requirement: C2-CHAIN-04 consistent snapshot read
The system SHALL return from `readSnapshot(goal_id)` all events (paging internally past 500 rows) and the chain head from a single read-only snapshot.

#### Scenario: C2-CHAIN-04a snapshot stable under concurrent appends
- GIVEN 一个有 1200 个事件的 Goal；读快照期间另一连接持续追加
- WHEN `readSnapshot` 后 `verifyChain(…, head)`
- THEN `ok: true`，`length` 等于快照链头的 `last_seq`
