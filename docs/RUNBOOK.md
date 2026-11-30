# CI Medic Operational Runbook

Each section below documents an operational incident scenario, diagnostic/remediation commands, and machine-checked expectations (`npm run runbook:drill`).

## Stuck goal

Inspect an active Goal's expired lease, pending command, and due timer:

```bash
npm run cli -- goal inspect "${GOAL_ID}"
```
<!-- expect: exit=0 contains="expired=true" -->

## Emergency stop

Issue an immediate kill on a running Goal and confirm it transitions to `stopped(kill_switch)`:

```bash
npm run cli -- kill "${GOAL_ID}"
```
<!-- expect: exit=0 contains="stopped(kill_switch)" -->

```bash
npm run cli -- goal show "${GOAL_ID}"
```
<!-- expect: exit=0 contains="stop_reason=kill_switch" -->

## After a host crash

After restarting the host following an abrupt SIGKILL while a Goal was `working`, inspect the trace to confirm a new agent turn after recovery:

```bash
npm run cli -- trace "${GOAL_ID}"
```
<!-- expect: exit=0 contains="chain head:" -->

## Hash chain verification failure

Verify an exported or stored Goal trace against its hash chain. A tampered event MUST exit with code `5` and identify the first broken sequence number:

```bash
npm run cli -- trace "${GOAL_ID}"
```
<!-- expect: exit=0 contains="chain head:" -->

```bash
npm run cli -- trace "${GOAL_ID}" --verify
```
<!-- expect: exit=5 contains="chain broken at seq" -->

## LLM circuit breaker open

When consecutive scripted provider failures open the circuit breaker, confirm the new Goal stops with `llm_unavailable`. The drill checks persisted turn-failure details for circuit-open behavior:

```bash
npm run cli -- goal show "${GOAL_ID}"
```
<!-- expect: exit=0 contains="stop_reason=llm_unavailable" -->

## Runaway guard fired

When L0 or L2 stops a runaway Worker or Super-agent with `runaway_detected`, inspect the trace to view all `guard.escalated` events (note: guarded stops are never retried automatically):

```bash
npm run cli -- trace "${GOAL_ID}"
```
<!-- expect: exit=0 contains="chain head:" -->
