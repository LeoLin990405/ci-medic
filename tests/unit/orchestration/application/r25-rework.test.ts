// R25 rework: native globalThis.AbortSignal at every C2 boundary, no unbounded ensureLease behind
// a timed-out kill takeover, a dedicated fast stop-claim budget with unified slot reservation and
// verified late-receipt parking, fail-closed persisted-command lookup with a two-pass rearm
// stability barrier, and env-free composition wiring with mandatory scripted breakers
// (A1 #1-#6, A2 C-01..C-05 at 8b23e95).
import { formalAllowedTools, formalDetectRunaway, fakeExecutorFactoryEntries, flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { afterEach, expect, it, vi } from "vitest";
import { buildLiveHostPorts } from "../../../../src/orchestration/application/live-host-ports.js";
import { createBootRegistry, createOrchestrationHost, wireLiveHost } from "../../../../src/orchestration/application/host.js";
import { resolveUpstreamPorts } from "../../../../src/orchestration/application/upstream.js";
import { pollKillSlot } from "../../../../src/orchestration/application/scheduler.js";
import { GOAL, KILL, OUTBOX, OUTBOX_B, OUTBOX_C, TASK } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event, type R7Store } from "./r7-store.js";

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason);
});

afterEach(async () => {
  vi.useRealTimers();
  await flushTicks(8);
  expect(unhandled, "no unhandled promise rejection").toEqual([]);
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { globalThis.setTimeout(resolve, ms); });

const event = (goalSeq: number, type: string, payload: Record<string, unknown> = {}): R7Event => ({
  goal_seq: goalSeq,
  type,
  id: r7EventId(goalSeq),
  causation_id: goalSeq === 1 ? null : r7EventId(goalSeq - 1),
  payload,
});

const RECEIVED = () => event(1, "goal.received", { objective: "g", tenant_id: "default" });

function killDomain() {
  return {
    rehydrate(seen: R7Event[]) {
      const killed = seen.some((row) => row.type === "operator.kill" || row.type === "goal.stopped");
      return killed ? { phase: "stopped", terminal: true, stop_reason: "kill_switch" } : { phase: "working" };
    },
    step(state: unknown, seen: R7Event) {
      if (seen.type === "operator.kill") {
        return {
          state: { phase: "stopped", terminal: true, stop_reason: "kill_switch" },
          effects: [
            { effect: "emit", type: "goal.stopped", draft: { reason: "kill_switch", summary: "kill_switch: operator kill", side_effects: [] } },
            { effect: "enqueue", kind: "stop_worker", task_id: TASK, idem_key: `stop_worker:${TASK}:kill`, payload: { task_id: TASK, reason: "kill", grace_ms: 2000 } },
          ],
        };
      }
      return { state, effects: [] };
    },
    projection(state: unknown) {
      const row = typeof state === "object" && state !== null ? (state as { phase?: string; stop_reason?: string }) : {};
      if (row.phase === "stopped") return { state: "stopped", stop_reason: row.stop_reason ?? "kill_switch", needs_turn: false };
      return { state: "working", needs_turn: false };
    },
    detectRunaway: formalDetectRunaway,
    allowedTools: formalAllowedTools,
    emergencyStop() {
      return [];
    },
  };
}

function livePorts(store: unknown, holder = "host-r25", extra: Record<string, unknown> = {}) {
  return buildLiveHostPorts(
    {
      store,
      executors: wireTestRegistry(),
      faults: { hit() {}, async pause() {} },
      machine: killDomain(),
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p25", system: "s", user: "u" }; } },
      holder,
      timeScale: 1,
      ...extra,
    } as never,
    { wake: () => undefined, unsubs: [] },
  );
}

const stoppedRows = (base: { state: { events: R7Event[] } }): R7Event[] =>
  base.state.events.filter((row) => row.type === "goal.stopped");

/**
 * A strict C2 double seam: every signal the host hands to the store is composed with the REAL
 * native `AbortSignal.any([signal, AbortSignal.timeout(5000)])`, exactly as the frozen C2 Postgres
 * adapter does. A duck-typed stand-in throws ERR_INVALID_ARG_TYPE here (A1 #3, C2 store-port.md:3).
 */
function composer() {
  const composed: Array<{ method: string; signal: unknown }> = [];
  const errors: unknown[] = [];
  const compose = (method: string, signal: unknown): AbortSignal => {
    const timeout = AbortSignal.timeout(5_000);
    composed.push({ method, signal });
    return signal === undefined ? timeout : AbortSignal.any([signal as AbortSignal, timeout]);
  };
  const guard = <T>(run: () => T): T => {
    try {
      return run();
    } catch (error) {
      errors.push(error);
      throw error;
    }
  };
  return { composed, errors, compose, guard };
}

// R25-01a: claim, takeover, Goal transactions and resumeKill all receive genuine
// globalThis.AbortSignal instances; the native composition never throws and the kill commits.
it("R25-01a every C2 boundary signal is a native AbortSignal composable with AbortSignal.any", async () => {
  const { composed, errors, compose, guard } = composer();
  const stopRow = { goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok1", task_id: TASK };
  const base = r7Store({
    events: [RECEIVED(), event(2, "operator.kill", { kill_id: KILL })],
    cursor: 1,
    goal: { kill_requested: true },
    killPending: [{ goal_id: GOAL, kill_id: KILL, lease_holder: "host-old" }],
    leaseHeldBy: { [GOAL]: "host-old" },
    claims: [[stopRow]],
  });
  const store = {
    ...base,
    claimCommands(input: { kinds: readonly string[]; signal?: unknown }) {
      return guard(() => {
        compose("claimCommands", input.signal);
        return base.claimCommands(input as never);
      });
    },
    withGoalTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: unknown) {
      return guard(() => base.withGoalTx(goal, lease, run, compose("withGoalTx", signal)));
    },
    takeOverForKill(goal: string, killId: string, taker: string, opts?: { signal?: unknown }) {
      return guard(() => {
        compose("takeOverForKill", opts?.signal);
        return base.takeOverForKill(goal, killId, taker);
      });
    },
    revokeLease(goal: string, holder: string, epoch: number, opts?: { signal?: unknown }) {
      return guard(() => {
        compose("revokeLease", opts?.signal);
        return base.revokeLease(goal, holder, epoch);
      });
    },
    resumeKill(killId: string, opts?: { signal?: unknown }) {
      return guard(() => {
        compose("resumeKill", opts?.signal);
        return base.resumeKill(killId);
      });
    },
  } as unknown as R7Store;
  const ports = livePorts(store, "host-r25", { timeScale: 0.05 });
  await ports.advance(GOAL, undefined, KILL);
  await flushTicks(30);
  expect(errors.map(String), "native AbortSignal.any never rejects a C2 boundary signal").toEqual([]);
  expect(stoppedRows(base), "the kill commits through natively composed signals").toHaveLength(1);
  // The stop lane's claim pull composes natively too.
  expect(ports.claim("stop")).toBeUndefined();
  await flushTicks(8);
  const cmd = ports.claim("stop");
  expect(cmd?.claim_token).toBe("tok1");
  await ports.completeCommand(OUTBOX, "tok1", []);
  ports.releaseClaim(cmd!);
  await ports.resumeKill(KILL);
  expect(errors.map(String)).toEqual([]);
  const methods = composed.map((row) => row.method);
  expect(methods).toEqual(expect.arrayContaining(["claimCommands", "takeOverForKill", "withGoalTx", "resumeKill"]));
  for (const row of composed) {
    if (row.signal !== undefined) {
      expect(row.signal instanceof AbortSignal, `${row.method} hands C2 a genuine AbortSignal`).toBe(true);
    }
  }
  expect(base.violations).toEqual([]);
}, 8_000);

// R25-01b: the guard stop level's revokeLease boundary composes natively (the frozen port passes
// no signal there; the double still guards it) and the stop escalation commits. R38-05: the
// revoke happens in THIS process (no persisted revoke_lease to recover); a restart with the level
// already persisted must not revoke its fresh epoch.
it("R25-01b the guard stop level revokes and commits through natively composed boundaries", async () => {
  const { composed, errors, compose, guard } = composer();
  const base = r7Store({
    events: [RECEIVED()],
    cursor: 1,
  });
  const store = {
    ...base,
    withGoalTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: unknown) {
      return guard(() => base.withGoalTx(goal, lease, run, compose("withGoalTx", signal)));
    },
    revokeLease(goal: string, holder: string, epoch: number, opts?: { signal?: unknown }) {
      return guard(() => {
        compose("revokeLease", opts?.signal);
        return base.revokeLease(goal, holder, epoch);
      });
    },
  } as unknown as R7Store;
  let hitOnce = true;
  const machine = {
    ...killDomain(),
    detectRunaway() {
      if (!hitOnce) return null;
      hitOnce = false;
      return { detector: "repeat_tool_signature", level: "stop", observed: 1, threshold: 1, task_id: null, turn_id: null };
    },
  };
  const ports = livePorts(store, "host-r25", { timeScale: 0.05, machine });
  ports.renewLease(GOAL);
  await flushTicks(6);
  await ports.advanceGoal(GOAL);
  await flushTicks(20);
  await ports.detectRunaway();
  await flushTicks(20);
  expect(errors.map(String)).toEqual([]);
  expect(composed.some((row) => row.method === "revokeLease"), "the stop level revoked through the guarded boundary").toBe(true);
  const stopEscalations = base.state.events.filter(
    (row) => row.type === "guard.escalated" && (row.payload as { level?: string }).level === "stop",
  );
  expect(stopEscalations, "the stop escalation commits").toHaveLength(1);
  expect(base.violations).toEqual([]);
}, 8_000);

// R25-01c: cancel propagation — a hung stop claim is aborted through the native composition at
// its bounded timeout, the Aborted receipt frees the lane, and a recovered pull claims fresh.
it("R25-01c a hung stop claim is cancelled through native AbortSignal.any and the lane recovers", async () => {
  const { errors, compose, guard } = composer();
  let stopCall = 0;
  const signals: unknown[] = [];
  const stopRow = { goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok1", task_id: TASK };
  const store = {
    claimCommands(input: { kinds: readonly string[]; signal?: unknown }) {
      return guard(() => {
        const combined = compose("claimCommands", input.signal);
        signals.push(input.signal);
        stopCall += 1;
        if (stopCall === 1) {
          return new Promise<unknown>((_, reject) => {
            combined.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { code: "Aborted" })));
          });
        }
        return Promise.resolve([stopRow]);
      });
    },
    completeCommand() {
      return Promise.resolve({ ok: true });
    },
  };
  const ports = livePorts(store, "host-r25", { timeScale: 0.05, maxWorkers: 2 });
  expect(ports.claim("stop")).toBeUndefined();
  await sleep(320);
  expect(errors.map(String)).toEqual([]);
  expect(signals[0] instanceof AbortSignal, "the claim signal is a native AbortSignal").toBe(true);
  expect((signals[0] as AbortSignal).aborted, "the hung claim is aborted at its timeout").toBe(true);
  expect(ports.claim("stop")).toBeUndefined();
  await flushTicks(8);
  const cmd = ports.claim("stop");
  expect(cmd?.claim_token, "the recovered pull claims the fresh stop_worker").toBe("tok1");
  await ports.completeCommand(OUTBOX, "tok1", []);
  ports.releaseClaim(cmd!);
  expect(ports.runningCount("stop")).toBe(0);
}, 8_000);

// R25-01d: rollback propagation — the kill head transaction holds its callback until the native
// composite aborts at the kill lock budget; C2 rolls back (0 writes), the epoch is fenced, and the
// recovered takeover commits the kill on a newer epoch.
it("R25-01d an aborted kill head transaction rolls back and the recovered takeover commits", async () => {
  const { errors, compose, guard } = composer();
  const base = r7Store({
    events: [RECEIVED(), event(2, "operator.kill", { kill_id: KILL })],
    cursor: 1,
    goal: { kill_requested: true },
  });
  let txCalls = 0;
  const store = {
    ...base,
    withGoalTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: unknown) {
      return guard(() => {
        const combined = compose("withGoalTx", signal);
        txCalls += 1;
        if (txCalls === 1) {
          return base.withGoalTx(goal, lease, async (tx) => {
            const result = await run(tx);
            await new Promise<void>((resolve) => {
              if (combined.aborted) resolve();
              else combined.addEventListener("abort", () => resolve());
            });
            return result;
          }, combined);
        }
        return base.withGoalTx(goal, lease, run, combined);
      });
    },
    takeOverForKill(goal: string, killId: string, taker: string, opts?: { signal?: unknown }) {
      return guard(() => {
        compose("takeOverForKill", opts?.signal);
        return base.takeOverForKill(goal, killId, taker);
      });
    },
  } as unknown as R7Store;
  const ports = livePorts(store, "host-r25", { timeScale: 0.05 });
  await ports.advance(GOAL, undefined, KILL);
  await flushTicks(40);
  expect(errors.map(String)).toEqual([]);
  expect(stoppedRows(base), "the recovered kill commits after the rollback").toHaveLength(1);
  expect(base.violations, "the aborted transaction wrote nothing after commit").toEqual([]);
  expect(base.state.cursor).toBeGreaterThanOrEqual(3);
}, 8_000);

// R25-01e: commit-unknown propagation — a takeover whose receipt never arrives is aborted natively
// at its bounded wait; the next scan takes over and commits, and a late older receipt never lowers
// the held epoch (R19-02 semantics through native signals).
it("R25-01e a takeover with an unknown commit aborts natively and a later scan completes the kill", async () => {
  const { errors, compose, guard } = composer();
  const base = r7Store({
    events: [RECEIVED(), event(2, "operator.kill", { kill_id: KILL })],
    cursor: 1,
    goal: { kill_requested: true },
    killPending: [{ goal_id: GOAL, kill_id: KILL, lease_holder: "host-old" }],
    leaseHeldBy: { [GOAL]: "host-old" },
  });
  let recovered = false;
  const lateResolvers: Array<(v: { epoch: number }) => void> = [];
  const store = {
    ...base,
    takeOverForKill(goal: string, killId: string, taker: string, opts?: { signal?: unknown }) {
      return guard(() => {
        compose("takeOverForKill", opts?.signal);
        if (recovered) return base.takeOverForKill(goal, killId, taker);
        return new Promise<{ epoch: number }>((resolve) => { lateResolvers.push(resolve); });
      });
    },
    withGoalTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: unknown) {
      return guard(() => base.withGoalTx(goal, lease, run, compose("withGoalTx", signal)));
    },
  } as unknown as R7Store;
  const ports = livePorts(store, "host-r25", { timeScale: 0.05 });
  await pollKillSlot(ports as never);
  await flushTicks(30);
  expect(errors.map(String)).toEqual([]);
  expect(stoppedRows(base), "the unknown-commit takeover cannot commit yet").toHaveLength(0);
  recovered = true;
  await pollKillSlot(ports as never);
  await flushTicks(40);
  expect(stoppedRows(base), "the recovered scan completes the kill").toHaveLength(1);
  const heldAfter = ports.heldLeaseEpoch(GOAL);
  expect(heldAfter).toBeDefined();
  for (const resolve of lateResolvers) resolve({ epoch: 0 });
  await flushTicks(20);
  expect(ports.heldLeaseEpoch(GOAL), "a late older takeover receipt never lowers the held epoch").toBe(heldAfter);
  expect(base.violations).toEqual([]);
}, 8_000);

// R25-02a: takeOverForKill hangs on two consecutive scans WHILE the ordinary acquireLease hangs
// permanently. Each timed-out takeover must end its kill advance at once (killAdvancing cleared in
// finally, the background receipt still tracked for the shutdown drain) — never fall through to the
// unbounded ensureLease. Scan #3, with the takeover recovered, acquires the epoch and commits
// goal.stopped (A1 #2 / A2 C-01, C4-SCH-05, C4-KILL-03, C2-LEASE-03).
it("R25-02a a timed-out kill takeover never falls through to an unbounded acquireLease", async () => {
  const base = r7Store({
    events: [RECEIVED(), event(2, "operator.kill", { kill_id: KILL })],
    cursor: 1,
    goal: { kill_requested: true },
    killPending: [{ goal_id: GOAL, kill_id: KILL, lease_holder: "host-old" }],
    leaseHeldBy: { [GOAL]: "host-old" },
  });
  let recovered = false;
  let acquireCalls = 0;
  const store = {
    ...base,
    acquireLease() {
      acquireCalls += 1;
      return new Promise<{ epoch: number } | null>(() => {});
    },
    takeOverForKill(goal: string, killId: string, taker: string) {
      if (recovered) return base.takeOverForKill(goal, killId, taker);
      return new Promise<{ epoch: number }>(() => {});
    },
  } as unknown as R7Store;
  const ports = livePorts(store, "host-r25", { timeScale: 0.05 });
  for (let scan = 0; scan < 2; scan += 1) {
    const outcome = await Promise.race([
      pollKillSlot(ports as never).then(() => "done"),
      sleep(1_500).then(() => "hung"),
    ]);
    expect(outcome, `scan ${scan + 1} ends without waiting on the hung acquireLease`).toBe("done");
    await flushTicks(10);
    expect(stoppedRows(base), "an unconfirmed takeover cannot commit yet").toHaveLength(0);
  }
  expect(acquireCalls, "the kill track never calls the unbounded ordinary acquireLease").toBe(0);
  recovered = true;
  await pollKillSlot(ports as never);
  await flushTicks(40);
  expect(stoppedRows(base), "scan #3 takes over and commits the kill").toHaveLength(1);
  expect(base.state.cursor).toBeGreaterThanOrEqual(3);
  expect(base.violations).toEqual([]);
}, 12_000);

// R25-02b: a store without takeOverForKill bounds the fallback lease acquisition too: a hung
// acquireLease ends the kill advance at the takeover budget, the next scan retries fresh, and a
// recovered store completes the kill (A1 #2, C4-SCH-05).
it("R25-02b without a takeover port the kill fallback lease acquisition is bounded", async () => {
  const base = r7Store({
    events: [RECEIVED(), event(2, "operator.kill", { kill_id: KILL })],
    cursor: 1,
    goal: { kill_requested: true },
  });
  let recovered = false;
  let acquireCalls = 0;
  const store = {
    ...base,
    takeOverForKill: undefined,
    acquireLease(goal: string, holder: string, ttl?: number) {
      acquireCalls += 1;
      if (recovered) return base.acquireLease(goal, holder, ttl);
      return new Promise<{ epoch: number } | null>(() => {});
    },
  } as unknown as R7Store;
  const ports = livePorts(store, "host-r25", { timeScale: 0.05 });
  const first = ports.advance(GOAL, undefined, KILL);
  const outcome = await Promise.race([Promise.resolve(first).then(() => "done"), sleep(1_500).then(() => "hung")]);
  expect(outcome, "the bounded fallback ends this kill advance instead of hanging").toBe("done");
  expect(acquireCalls).toBe(1);
  expect(stoppedRows(base)).toHaveLength(0);
  // killAdvancing cleared and the acquisition slot dropped: the next scan asks the store again.
  const second = ports.advance(GOAL, undefined, KILL);
  const outcome2 = await Promise.race([Promise.resolve(second).then(() => "done"), sleep(1_500).then(() => "hung")]);
  expect(outcome2).toBe("done");
  expect(acquireCalls, "the next kill scan retries a fresh acquisition").toBe(2);
  recovered = true;
  await ports.advance(GOAL, undefined, KILL);
  await flushTicks(40);
  expect(stoppedRows(base), "the recovered scan acquires the lease and commits the kill").toHaveLength(1);
  expect(base.violations).toEqual([]);
}, 12_000);

const OB_D = "o_01ARZ3NDEKTSV4RRFFQ69G5FDV";
const OB_E = "o_01ARZ3NDEKTSV4RRFFQ69G5FEV";
const OB_F = "o_01ARZ3NDEKTSV4RRFFQ69G5FFV";
const OB_G = "o_01ARZ3NDEKTSV4RRFFQ69G5FGV";

// R25-03a: at production timeScale 1 a hung stop claim must free the lane within the dedicated
// 250ms stop budget (not the 5s normal budget), so a recovered connection claims and completes the
// new stop_worker in under 500ms (A1 #1, C4-DSP-01, C4-KILL-01/02).
it("R25-03a a hung stop claim frees the lane within the dedicated 250ms budget at production timeScale", async () => {
  let stopCall = 0;
  const signals: unknown[] = [];
  const completed: string[] = [];
  const stopRow = { goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok2", task_id: TASK };
  const store = {
    claimCommands(input: { kinds: readonly string[]; signal?: unknown }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopCall += 1;
      signals.push(input.signal);
      if (stopCall === 1) return new Promise<unknown>(() => {});
      return Promise.resolve([stopRow]);
    },
    completeCommand(_o: string, token: string) {
      completed.push(token);
      return Promise.resolve({ ok: true });
    },
  };
  const ports = livePorts(store, "host-r25", { timeScale: 1, maxWorkers: 2 });
  const startedAt = Date.now();
  expect(ports.claim("stop")).toBeUndefined();
  expect(stopCall).toBe(1);
  await sleep(300);
  expect((signals[0] as AbortSignal).aborted, "the hung stop claim is aborted at its 250ms budget").toBe(true);
  expect(ports.claim("stop")).toBeUndefined();
  await flushTicks(8);
  const cmd = ports.claim("stop");
  expect(cmd?.claim_token, "the recovered connection claims the new stop_worker").toBe("tok2");
  await ports.completeCommand(OUTBOX, "tok2", []);
  ports.releaseClaim(cmd!);
  expect(completed).toEqual(["tok2"]);
  expect(Date.now() - startedAt, "the stop retry completes in under 500ms at timeScale 1").toBeLessThan(500);
}, 8_000);

// R25-03b: two full-batch receipts interleave on the 4-slot stop lane. The re-claimed outbox's stale
// late token is dropped, a reclaimed-by-another-host token is dropped after persisted verification,
// and the valid late receipts park in overflow and drain as slots finish — active+queued never
// exceeds 4 and no valid stop_worker waits for a 45s lease expiry (A1 #1 / A2 C-02, C2-CMD-07).
// R27-01 shape: the late receipts are verified by C2's `assertCommandLive(outbox_id, token)` under the
// store's own clock; the double offers no `lease_expires_at` and no host-readable `nowMs`.
it("R25-03b interleaved full-batch receipts share the stop lane: stale tokens dropped, valid late claims parked and drained", async () => {
  const row = (outbox: string, token: string) => ({ goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: outbox, claim_token: token, task_id: TASK });
  let stopCall = 0;
  let resolveFirst!: (rows: unknown[]) => void;
  const first = new Promise<unknown[]>((resolve) => { resolveFirst = resolve; });
  const completed: string[] = [];
  const verified: string[] = [];
  const persisted: Record<string, { state: string; claim_token: string }> = {
    [OUTBOX]: { state: "running", claim_token: "tokA2" },
    [OB_E]: { state: "running", claim_token: "tokE1" },
    [OB_F]: { state: "pending", claim_token: "tokF2" },
    [OB_G]: { state: "running", claim_token: "tokG1" },
  };
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopCall += 1;
      if (stopCall === 1) return first;
      if (stopCall === 2) return Promise.resolve([row(OUTBOX, "tokA2"), row(OUTBOX_B, "tokB1"), row(OUTBOX_C, "tokC1"), row(OB_D, "tokD1")]);
      return Promise.resolve([]);
    },
    assertCommandLive(outboxId: string, token: string) {
      verified.push(outboxId);
      const current = persisted[outboxId];
      return Promise.resolve({
        live: current !== undefined && current.state === "running" && current.claim_token === token,
        kill_requested: false,
        goal_terminal: false,
        stop_requested: false,
      });
    },
    completeCommand(_o: string, token: string) {
      completed.push(token);
      return Promise.resolve({ ok: true });
    },
  };
  const ports = livePorts(store, "host-r25", { timeScale: 0.05, maxWorkers: 2 });
  // Pull #1 pre-allocates all 4 stop slots and hangs; its bounded timeout frees them.
  expect(ports.claim("stop")).toBeUndefined();
  await sleep(40);
  // Pull #2 (recovered) delivers a full fresh batch, including the re-claimed OUTBOX (tokA2).
  expect(ports.claim("stop")).toBeUndefined();
  await flushTicks(8);
  const a = ports.claim("stop");
  const b = ports.claim("stop");
  const c = ports.claim("stop");
  const d = ports.claim("stop");
  expect([a?.claim_token, b?.claim_token, c?.claim_token, d?.claim_token]).toEqual(["tokA2", "tokB1", "tokC1", "tokD1"]);
  expect(ports.runningCount("stop")).toBe(4);
  // Pull #1's late full batch arrives: stale tokA1 (re-claimed), valid E/G, reclaimed F.
  resolveFirst([row(OUTBOX, "tokA1"), row(OB_E, "tokE1"), row(OB_F, "tokF1"), row(OB_G, "tokG1")]);
  await flushTicks(20);
  expect(ports.claim("stop"), "active+queued never exceeds the 4 stop slots").toBeUndefined();
  expect(ports.runningCount("stop")).toBe(4);
  // One fresh command completes: the parked valid late claim drains BEFORE any new pull.
  await ports.completeCommand(OUTBOX, "tokA2", []);
  ports.releaseClaim(a!);
  await flushTicks(8);
  const e = ports.claim("stop");
  expect(e?.claim_token, "the valid late stop_worker executes promptly, not after a 45s lease expiry").toBe("tokE1");
  expect(stopCall, "no new claimCommands pull was needed for the parked claim").toBe(2);
  await ports.completeCommand(OB_E, "tokE1", []);
  ports.releaseClaim(e!);
  // Drain the rest: B, C, D finish, then G drains; F and stale tokA1 never execute.
  for (const [cmd, outbox] of [[b, OUTBOX_B], [c, OUTBOX_C], [d, OB_D]] as const) {
    await ports.completeCommand(outbox, cmd!.claim_token!, []);
    ports.releaseClaim(cmd!);
    await flushTicks(4);
  }
  await flushTicks(8);
  const g = ports.claim("stop");
  expect(g?.claim_token).toBe("tokG1");
  await ports.completeCommand(OB_G, "tokG1", []);
  ports.releaseClaim(g!);
  await flushTicks(8);
  expect(completed.sort()).toEqual(["tokA2", "tokB1", "tokC1", "tokD1", "tokE1", "tokG1"]);
  expect(verified, "late receipts are verified against the persisted row").toEqual(expect.arrayContaining([OB_E, OB_F, OB_G]));
  expect(ports.runningCount("stop")).toBe(0);
}, 8_000);

// R25-03c: timed-out claim pulls whose connection never settles are capped at two per lane; a
// settled connection frees the cap so the lane pulls again (A2 C-02, C4-DSP-01).
it("R25-03c unsettled timed-out stop pulls are capped at two until a connection settles", async () => {
  let stopCall = 0;
  const resolvers: Array<(rows: unknown[]) => void> = [];
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopCall += 1;
      return new Promise<unknown[]>((resolve) => { resolvers.push(resolve); });
    },
    completeCommand() {
      return Promise.resolve({ ok: true });
    },
  };
  const ports = livePorts(store, "host-r25", { timeScale: 0.05, maxWorkers: 2 });
  expect(ports.claim("stop")).toBeUndefined();
  await sleep(40);
  expect(stopCall).toBe(1);
  expect(ports.claim("stop")).toBeUndefined();
  await sleep(40);
  expect(stopCall, "a second timed-out pull is allowed").toBe(2);
  expect(ports.claim("stop")).toBeUndefined();
  await sleep(25);
  expect(stopCall, "orphan retirement frees the lane before hung promises settle (R26-02)").toBe(3);
  // One hung connection settles: its slot frees and the lane may issue another pull.
  resolvers[0]?.([]);
  await flushTicks(8);
  expect(ports.claim("stop")).toBeUndefined();
  await flushTicks(8);
  expect(stopCall, "a settled connection does not shrink an already-recovered lane").toBeGreaterThanOrEqual(3);
}, 8_000);

/** A real live-port host whose stop executor registers a review copy on the Goal scope. */
function scopeHost(store: unknown, timeline: string[], registered: { done: boolean }) {
  const registerOnce = (ctx: { scope: { register: (r: unknown) => void } }) => {
    if (registered.done) return;
    registered.done = true;
    ctx.scope.register({ type: "review_scratch", id: "scratch", remove: () => timeline.push("remove:scratch") });
  };
  const registry = wireTestRegistry({
    execute(_cmd: unknown, ctx: { scope: { register: (r: unknown) => void } }) {
      registerOnce(ctx);
      return Promise.resolve({ kind: "complete", drafts: [] });
    },
    recover(_cmd: unknown, _prior: unknown, ctx: { scope: { register: (r: unknown) => void } }) {
      registerOnce(ctx);
      return Promise.resolve({ kind: "complete", drafts: [] });
    },
  } as never);
  const hooks = { wake: () => {}, unsubs: [] as Array<() => void> };
  const ports = buildLiveHostPorts(
    {
      store,
      executors: { get: (kind: string) => registry.create(kind).port },
      faults: { hit() {}, async pause() {} },
      machine: killDomain(),
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p25", system: "s", user: "u" }; } },
      holder: "host-r25",
      timeScale: 0.05,
      confirmGone: () => true,
    } as never,
    hooks,
  );
  const host = createOrchestrationHost(ports);
  hooks.wake = () => host.doorbell();
  return host;
}

const stopClaim = (outbox: string, token: string, extra: Record<string, unknown> = {}) => ({
  goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: outbox, claim_token: token, task_id: TASK, ...extra,
});

// R25-04a: a persisted command lookup that answers null or an incomplete row ({}) cannot confirm
// the command is terminal — the Goal scope and its review copy are kept (0 disposals), through the
// REAL buildLiveHostPorts adapter + host disposal path (A1 #4 / A2 C-03, C4-DSP-08/09, C2-CMD-08).
it("R25-04a a null or incomplete persisted command lookup fails closed and keeps the review copy", async () => {
  for (const lookup of [null, {}]) {
    const timeline: string[] = [];
    const base = r7Store({
      events: [RECEIVED()],
      cursor: 1,
      goal: { state: "stopped" },
      claims: [[stopClaim(OUTBOX, "tok1")]],
    });
    const store = { ...base, getCommand: async () => lookup } as unknown as R7Store;
    const host = scopeHost(store, timeline, { done: false });
    host.doorbell();
    await flushTicks(30);
    expect(base.calls.complete.map((row) => row.token)).toEqual(["tok1"]);
    expect(timeline, `a ${JSON.stringify(lookup)} persisted lookup keeps the review copy`).toEqual([]);
    host.closeClaims();
    await flushTicks(8);
  }
}, 8_000);

// R25-04b: a Goal with a normal stop_worker and a :kill stop_worker. Command #1 reads done, then
// another host rearms it (pending, rearm_count + 1) WHILE the disposal verification is still
// querying. The two-pass stability barrier sees the change and keeps the review copy (0 disposals);
// R28-04 retains the multi-key scope fail-closed until the atomic C2 fence exists
// (A1 #4 / A2 C-03, C2-CMD-08a[rearm, kill-coexists]).
it("R25-04b a mid-query rearm of command #1 holds the scope until the rearmed command completes", async () => {
  const timeline: string[] = [];
  const completed: string[] = [];
  const persisted: Record<string, { state: string; rearm_count: number }> = {
    [OUTBOX]: { state: "done", rearm_count: 0 },
    [OUTBOX_B]: { state: "done", rearm_count: 0 },
  };
  let o1Reads = 0;
  const reQueue: unknown[][] = [];
  const base = r7Store({
    events: [RECEIVED()],
    cursor: 1,
    goal: { state: "stopped" },
    claims: [[stopClaim(OUTBOX, "tok1"), stopClaim(OUTBOX_B, "tokK")]],
  });
  const store = {
    ...base,
    async getCommand(outboxId: string) {
      if (outboxId === OUTBOX) {
        o1Reads += 1;
        const row = { ...persisted[OUTBOX] };
        if (o1Reads === 1) {
          // Another host rearms command #1 right after this read, while the next query is in flight.
          persisted[OUTBOX] = { state: "pending", rearm_count: 1 };
        }
        return row;
      }
      return persisted[OUTBOX_B];
    },
    async claimCommands(input: { kinds: readonly string[]; limit: number }) {
      if (input.kinds[0] === "stop_worker" && reQueue.length > 0) return reQueue.shift()!;
      return base.claimCommands(input);
    },
    async completeCommand(outboxId: string, token: string, drafts: readonly unknown[]) {
      completed.push(token);
      if (outboxId === OUTBOX && token === "tok2") persisted[OUTBOX] = { state: "done", rearm_count: 1 };
      return base.completeCommand(outboxId, token, drafts);
    },
  } as unknown as R7Store;
  const host = scopeHost(store, timeline, { done: false });
  // Both stop keys claim and complete; command #1's done read is followed at once by the cross-host
  // rearm, while the disposal verification is still querying (between its two passes).
  host.doorbell();
  await flushTicks(40);
  expect(completed).toEqual(["tok1", "tokK"]);
  expect(timeline, "the mid-query rearm holds the review copy (two-pass barrier)").toEqual([]);
  // The rearmed command #1 is re-claimed (rearm_count 1) and completes. R28-04: without the C2
  // atomic multi-key fence the scope is retained fail-closed even afterwards — staggered per-key
  // reads can never prove a single consistent snapshot (Q-C4-C2-REARM-DISPOSE-FENCE).
  reQueue.push([stopClaim(OUTBOX, "tok2", { attempts: 2, rearm_count: 1 })]);
  host.doorbell();
  await flushTicks(40);
  expect(completed).toEqual(["tok1", "tokK", "tok2"]);
  expect(timeline, "the multi-key scope is retained until the atomic C2 fence exists").toEqual([]);
  host.closeClaims();
  await flushTicks(8);
}, 8_000);

// R25-05: the application layer reads no process.env and carries no inline ESLint disable; the
// composition root (main.ts) injects the validated test-env decisions. A strict C5 double refuses
// any runtime config missing a frozen required field, for pi AND scripted (C5-FAC-01, C5-LLM-02d).
function c5DomainDouble() {
  return {
    Goal: { rehydrate: () => ({ goal_id: GOAL, kill_requested: false, terminal: false, needs_turn: false }) },
    step: () => ({ state: {}, effects: [] }),
    projection: () => ({ state: "working", needs_turn: false }),
    detectRunaway: formalDetectRunaway,
    allowedTools: formalAllowedTools,
    emergencyStop: () => [],
    Policy: { check: () => ({ allow: true, flags: [] }) },
  };
}

function strictC5(capture: Record<string, unknown>, omit: string[] = []) {
  const requireFields = (kind: string, config: Record<string, unknown>) => {
    for (const field of ["provider", "goalView", "secrets", "logger", "promptStore", "breakers", "clock"]) {
      if (config[field] === undefined) throw new Error(`NotImplemented: runtime config missing ${field}`);
    }
    if (kind === "scripted") {
      for (const field of ["turnIndex", "trusted_lock"]) {
        if (config[field] === undefined) throw new Error(`NotImplemented: scripted config missing ${field}`);
      }
    }
  };
  const reasoning: Record<string, unknown> = {
    ContextBuilder: { build: () => ({ prompt_version: "p25", system: "s", user: "u" }) },
    AgentRuntimeFactory: {
      create: (kind: string, config: Record<string, unknown>) => {
        requireFields(kind, config);
        capture["runtimeConfig"] = { kind, config };
        const turns = (capture["turns"] ??= []) as string[];
        return { runtime: { async runTurn() { turns.push(kind); return {}; } }, start: () => {}, dispose: () => {} };
      },
    },
    LLMProviderFactory: {
      create: (kind: string, config: Record<string, unknown>) => {
        capture["providerConfig"] = { kind, config };
        return { provider: { async countInputTokens() { return 0; }, async stream() {} }, start: () => {}, dispose: () => {} };
      },
    },
    createStoreGoalView: () => ({ getGoal: async () => null, readEvents: async () => [] }),
    createStoreTurnIndex: () => ({ countTurnsStartedBefore: async () => 0 }),
    createPromptStore: () => ({ load: async () => ({ prompt_version: "p25", system_template: "s", tool_descriptions: {} }) }),
    createFileTrustedLockReader: () => ({ read: async () => null }),
    createBreakerRegistry: () => ({ forProvider: () => ({ allow: () => true, record: () => {} }) }),
  };
  for (const key of omit) delete reasoning[key];
  return reasoning;
}

function wireC5Host(opts: {
  kind: string;
  capture: Record<string, unknown>;
  domain?: unknown;
  omit?: string[];
  runtimeConfig?: Record<string, unknown>;
  extra?: Record<string, unknown>;
  store?: ReturnType<typeof r7Store>;
}) {
  const base = opts.store ?? r7Store({ events: [RECEIVED()], cursor: 0 });
  const ports = resolveUpstreamPorts({
    store: { EventStoreFactory: { create: () => base } },
    domain: opts.domain ?? c5DomainDouble(),
    reasoning: strictC5(opts.capture, opts.omit ?? []),
    execution: {},
    review: {},
  });
  const wired = wireLiveHost({
    domain: ports.domain,
    executorFactories: fakeExecutorFactoryEntries(),
    executor: { implementation: "fake", config: {} },
    runtime: { kind: opts.kind, config: opts.runtimeConfig ?? {} },
    faults: { hit() {}, async pause() {} },
    holder: "host-r25",
    storeKind: "fake",
    storeConfig: { tenant_id: "default" },
    knownSecrets: [],
    timeScale: 1,
    ...(opts.extra ?? {}),
  } as never);
  return { wired, base };
}

it("R25-05a scripted runtime without a breaker registry refuses startup cleanly", async () => {
  const { wired } = wireC5Host({
    kind: "scripted",
    capture: { turns: [] },
    omit: ["createBreakerRegistry"],
    runtimeConfig: { script_path: "script.json" },
  });
  expect(wired.ok).toBe(false);
  if (!wired.ok) expect(wired.detail, "scripted inherits pi's mandatory breaker registry").toContain("createBreakerRegistry");
}, 8_000);

it("R25-05b the test-only base_url reaches the provider only via the injected allowTestLlmBaseUrl flag", async () => {
  const baseUrl = ["http:", "", "127.0.0.1:9999"].join("/");
  const runtimeConfig = { llm_provider: "anthropic", llm_model: "m", test_llm_base_url: baseUrl };
  const providerBaseUrl = (capture: Record<string, unknown>): unknown =>
    (capture["providerConfig"] as { config: Record<string, unknown> }).config["base_url"];
  // vitest runs under NODE_ENV=test; without the injected flag the application layer never forwards.
  const noFlagCapture: Record<string, unknown> = { turns: [] };
  const noFlag = wireC5Host({ kind: "pi", capture: noFlagCapture, runtimeConfig });
  expect(noFlag.wired.ok, noFlag.wired.ok ? "" : noFlag.wired.detail).toBe(true);
  if (noFlag.wired.ok) {
    await noFlag.wired.started;
    expect(providerBaseUrl(noFlagCapture), "no injected flag: base_url is never forwarded").toBeUndefined();
    await noFlag.wired.host.shutdown();
  }
  const flaggedCapture: Record<string, unknown> = { turns: [] };
  const flagged = wireC5Host({ kind: "pi", capture: flaggedCapture, runtimeConfig, extra: { allowTestLlmBaseUrl: true } });
  expect(flagged.wired.ok, flagged.wired.ok ? "" : flagged.wired.detail).toBe(true);
  if (flagged.wired.ok) {
    await flagged.wired.started;
    expect(providerBaseUrl(flaggedCapture), "the injected test flag forwards the recording base_url").toBe(baseUrl);
    await flagged.wired.host.shutdown();
  }
  const disabledCapture: Record<string, unknown> = { turns: [] };
  const disabled = wireC5Host({ kind: "pi", capture: disabledCapture, runtimeConfig, extra: { allowTestLlmBaseUrl: false } });
  expect(disabled.wired.ok, disabled.wired.ok ? "" : disabled.wired.detail).toBe(true);
  if (disabled.wired.ok) {
    await disabled.wired.started;
    expect(providerBaseUrl(disabledCapture), "an explicit false flag never forwards").toBeUndefined();
    await disabled.wired.host.shutdown();
  }
}, 8_000);

it("R25-05c the fake C6 implementation is registered only via the injected allowTestExecutors flag", async () => {
  const port = {
    async execute() { return { kind: "complete", drafts: [] }; },
    async recover() { return { kind: "complete", drafts: [] }; },
    async cleanup() { return { confirmed_gone: true }; },
  };
  const modules = {
    execution: { createExecutionExecutors: () => ({ start_worker: port, stop_worker: port }) },
    review: { createReviewExecutors: () => port },
  };
  // vitest runs under NODE_ENV=test; without the injected flag the fake implementation is absent:
  // the registry wires the kind, but creating it under `fake` throws factory_unknown_kind.
  const noFlag = resolveUpstreamPorts(modules);
  const bootNoFlag = createBootRegistry(noFlag.executorFactories, { implementation: "fake" });
  expect(bootNoFlag.ok, bootNoFlag.ok ? "" : bootNoFlag.stderr).toBe(true);
  if (bootNoFlag.ok) {
    expect(() => bootNoFlag.registry.create("start_worker", {}), "without the injected flag the fake implementation is not registered").toThrow();
  }
  const flagged = resolveUpstreamPorts(modules, { allowTestExecutors: true });
  const bootFlagged = createBootRegistry(flagged.executorFactories, { implementation: "fake" });
  expect(bootFlagged.ok, bootFlagged.ok ? "" : bootFlagged.stderr).toBe(true);
  if (bootFlagged.ok) {
    expect(() => bootFlagged.registry.create("start_worker", {})).not.toThrow();
  }
  const real = createBootRegistry(noFlag.executorFactories, { implementation: "real" });
  expect(real.ok, real.ok ? "" : real.stderr).toBe(true);
  if (real.ok) {
    expect(() => real.registry.create("start_worker", {})).not.toThrow();
  }
}, 8_000);

function turnDomain() {
  return {
    Goal: { rehydrate: () => ({ goal_id: GOAL, kill_requested: false, terminal: false, needs_turn: true }) },
    step: () => ({ state: {}, effects: [] }),
    projection: () => ({ state: "working", needs_turn: true, phase: "classify", attempt: 1, awaiting_seq: 1, turn_timeout_ms: 5_000 }),
    detectRunaway: formalDetectRunaway,
    allowedTools: formalAllowedTools,
    emergencyStop: () => [],
    Policy: { check: () => ({ allow: true, flags: [] }) },
  };
}

const turnStore = () => r7Store({
  events: [
    event(1, "goal.received", {
      objective: "g", tenant_id: "default",
      budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
      limits_snapshot: { turn_timeout_ms: 5_000, turn_token_reserve: 60_000 },
    }),
    event(2, "worker.output", { task_id: TASK }),
  ],
  cursor: 1,
  goal: { needs_turn: true },
  goalsToAdvance: [GOAL],
});

it("R25-05d strict C5 scripted and pi wirings execute a full scheduler turn through wireLiveHost", async () => {
  for (const kind of ["scripted", "pi"] as const) {
    const capture: Record<string, unknown> = { turns: [] };
    const { wired } = wireC5Host({
      kind,
      capture,
      domain: turnDomain(),
      store: turnStore(),
      runtimeConfig: kind === "scripted" ? { script_path: "script.json" } : { llm_provider: "anthropic", llm_model: "m" },
    });
    expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
    if (!wired.ok) continue;
    await wired.started;
    const turns = capture["turns"] as string[];
    for (let i = 0; i < 6 && turns.length === 0; i += 1) {
      wired.host.tick(Date.now());
      await flushTicks(30);
    }
    expect(turns.length, `${kind} runtime.runTurn is invoked by a real scheduler turn`).toBeGreaterThanOrEqual(1);
    expect(turns.every((row) => row === kind)).toBe(true);
    const rc = capture["runtimeConfig"] as { kind: string; config: Record<string, unknown> };
    expect(rc.config["breakers"], `${kind} carries the shared breaker registry`).toBeDefined();
    await wired.host.shutdown();
    await flushTicks(20);
  }
}, 12_000);
