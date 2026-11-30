# C2 specs: concurrency invariants

测试在 `tests/contract/concurrency/`，归入 gate 的 `test:contract`，只跑 `[postgres]`。交错由测试屏障驱动存储钩子（工厂第三参数 `options.hooks`：`afterSeqAllocated`、`beforeFenceCheck`、`afterBulkheadCount`、`afterAdmissionCount`、`beforeCommandDone`、`afterKillMemberCommit`、`inAdvanceFn`；只在 `NODE_ENV=test` 时允许），不靠 sleep。用到随机数的用例使用打印在输出中的固定种子。每个用例重复 3 次，全部通过才算通过。

### Requirement: C2-CONC-01 concurrent writers create no gaps and readers never skip
The system SHALL keep a Goal's sequence contiguous and its chain valid under concurrent fenced writers serialized only by the Goal row lock, and SHALL let each reader that reads after its own cursor observe only contiguous ranges with no repeats (the design §7.1 regression).

#### Scenario: C2-CONC-01a twenty writers and three readers
- GIVEN 连接池 ≥ 24；一个新建的 Goal（seq 1 为 `goal.received`）和 20 条被有效领取的 `start_worker`；20 个写者各用自己的令牌开 50 个事务、每个追加 1 个 `worker.output`；同时 3 个读者各自循环 `readEvents(g, cursor, 500)` 并把自己的 cursor 推进到读到的最大 seq
- WHEN 全部结束、读者追上
- THEN `goal_seq` 恰为 1..1001，`verifyChain(…, head)` 为 `ok`；**每个读者单独**：每次读到的序号都从 `cursor+1` 起连续，全过程无重复，最终 cursor = 1001

#### Scenario: C2-CONC-01b interleaving forced at sequence allocation
- GIVEN 钩子 `afterSeqAllocated` 让写者 W1 分配序号后暂停，直到写者 W2 已发起追加
- WHEN 放行 W1
- THEN W2 的序号 = W1 + 1，且 W2 的提交发生在 W1 之后；去掉 Goal 行锁后此场景必然失败（变异检查）

### Requirement: C2-CONC-02 two hosts racing for one goal
The system SHALL ensure that, when two holders contend for the same Goal, advances under different holders are separated by a strictly increasing epoch, advances of one epoch come from one holder, and both holders make progress.

#### Scenario: C2-CONC-02a alternating holders with increasing epochs
- GIVEN 两个 holder 和一个固定种子的调度表：每轮指定谁先 acquire（ttl 200 ms）、在 `withGoalTx` 里追加一个 `agent.turn.started`，提交成功后测试记录 `(goal_seq, holder, epoch)`，再按表决定是否 release；不 release 的一轮等到过期；最多 60 轮，直到两个 holder 各成功 5 次
- WHEN 结束后把记录按 `goal_seq` 排序并与库里事件逐一对照
- THEN 每条记录对应库里一个事件；两个 holder 都 ≥ 5 次；相邻两条 holder 不同时后者 epoch 严格更大；同一 epoch 的记录全部来自同一 holder

### Requirement: C2-CONC-03 combined concurrency without deadlocks
The system SHALL keep C2-ADM-01b, C2-CMD-01a, C2-CMD-06b and C2-CMD-09b true when they run at the same time on independent Goals, and C2-CMD-04a true on its own database (the bulkhead is global), with no transaction aborted by deadlock.

#### Scenario: C2-CONC-03a concurrent variants pass together
- GIVEN 同一测试进程中：在数据库 D1 上同时运行 C2-ADM-01b、C2-CMD-01a、C2-CMD-06b、C2-CMD-09b 的并发版本（各用独立 Goal 与命令、独立屏障）；在数据库 D2 上同时运行 C2-CMD-04a
- WHEN 全部结束
- THEN 各场景的断言都成立；没有任何客户端收到 SQLSTATE `40P01`
