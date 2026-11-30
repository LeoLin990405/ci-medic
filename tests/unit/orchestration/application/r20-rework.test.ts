// R20: dual-Codex REWORK regressions R20-01..R20-06.
// Frozen C2 shapes only: listKillPending() → goal_id[], listIncompleteKills() →
// [{kill_id, registered_at, pending_goal_ids}], noteDelivery → {count, consumed},
// completeCommand / failCommand → {ok, …} | {ok: false, reason: "stale_claim"}.
import { afterEach, expect, it, vi } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { flushTicks, wireTestRegistry } from "./r6-helpers.js";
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

const event = (goalSeq: number, type: string, payload: Record<string, unknown> = {}): R7Event => ({
  goal_seq: goalSeq,
  type,
  id: r7EventId(goalSeq),
  causation_id: goalSeq === 1 ? null : r7EventId(goalSeq - 1),
  payload,
});

const LOOPY_LIMITS = {
  turn_timeout_ms: 5_000,
  turn_token_reserve: 60_000,
  guard_delivery_max: 10_000,
  guard_causation_depth_max: 10_000,
  guard_events_per_minute_max: 10_000,
};

const RECEIVED = event(1, "goal.received", {
  objective: "fix the off-by-one",
  budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
  limits_snapshot: LOOPY_LIMITS,
});

const operatorKill = (goalSeq: number, killId: string): R7Event => event(goalSeq, "operator.kill", { scope: "goal", kill_id: killId });

/** C3 double whose kill exit emits a C1-valid goal.stopped and the kill-keyed stop command. */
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
            {
              effect: "emit",
              type: "goal.stopped",
              draft: { reason: "kill_switch", summary: "kill_switch: operator kill", side_effects: [] },
            },
            {
              effect: "enqueue",
              kind: "stop_worker",
              task_id: TASK,
              idem_key: `stop_worker:${TASK}:kill`,
              payload: { task_id: TASK, reason: "kill", grace_ms: 2000 },
            },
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
    emergencyStop() {
      return [];
    },
  };
}

function livePorts(
  store: unknown,
  machine: { rehydrate: unknown; step: unknown; projection: unknown; emergencyStop: unknown },
  holder: string,
  extra: Record<string, unknown> = {},
) {
  return importAllOrFail("src/orchestration/application/live-host-ports.ts", ["buildLiveHostPorts"]).then(({ buildLiveHostPorts }) =>
    buildLiveHostPorts(
      {
        store,
        executors: wireTestRegistry(),
        faults: { hit() {}, async pause() {} },
        machine,
        policy: { check() { return { allow: true }; } },
        runtime: { async runTurn() { return {}; } },
        contextBuilder: { build() { return { prompt_version: "p20", system: "s", user: "u" }; } },
        holder,
        timeScale: 1,
        ...extra,
      },
      { wake: () => undefined, unsubs: [] },
    ),
  );
}

/** Poll until `predicate` holds or `ms` elapsed; the answer says which. */
async function until(predicate: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return false;
    await flushTicks(1);
  }
}

/** One r7Store per Goal behind the frozen port, routed by `goal_id`. */
function goalStores(goals: Record<string, R7Store>, stalled: readonly string[] = []) {
  const of = (goalId: string): R7Store => goals[goalId] ?? goals[GOAL]!;
  const never = <T>(): Promise<T> => new Promise<T>(() => undefined);
  const isStalled = (goalId: string): boolean => stalled.includes(goalId);
  return {
    goals,
    readEvents(goalId: string, afterSeq: number, limit: number): Promise<R7Event[]> {
      if (isStalled(goalId)) return never<R7Event[]>();
      return of(goalId).readEvents(GOAL, afterSeq, limit);
    },
    getGoal(goalId?: string): Promise<Record<string, unknown>> {
      const id = typeof goalId === "string" && goalId.length > 0 ? goalId : GOAL;
      if (isStalled(id)) return never<Record<string, unknown>>();
      return of(id).getGoal(GOAL);
    },
    acquireLease(goalId: string, holder: string, ttlMs?: number) {
      return of(goalId).acquireLease(GOAL, holder, ttlMs);
    },
    renewLease(goalId: string, holder: string, epoch: number) {
      return of(goalId).renewLease(GOAL, holder, epoch);
    },
    releaseLease(goalId: string, holder: string, epoch: number) {
      return of(goalId).releaseLease(GOAL, holder, epoch);
    },
    takeOverForKill(goalId: string, killId: string, taker: string) {
      return of(goalId).takeOverForKill(GOAL, killId, taker);
    },
    withGoalTx(goalId: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      return of(goalId).withGoalTx(GOAL, lease, run, signal);
    },
    withEmergencyTx(goalId: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      return of(goalId).withEmergencyTx(GOAL, lease, run, signal);
    },
    noteDelivery(goalId: string, lease: unknown, consumer: string, seq: number, signal?: AbortSignal) {
      return of(goalId).noteDelivery(GOAL, lease, consumer, seq, signal);
    },
    countRecentEvents(goalId: string, _windowS: number, _filter: { exclude_types: string[] }) {
      return of(goalId).countRecentEvents();
    },
  };
}

const GOAL_B = "g_01ARZ3NDEKTSV4RRFFQ69G5FBV";
const KILL_B = "kill-bbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const bStopped = (storeB: R7Store): boolean => storeB.state.events.some((row) => row.type === "goal.stopped");
const coded = (code: string): Error => Object.assign(new Error(code), { code });

// R20-01a: cold start. listIncompleteKills() never answers, but Goal B's own stream already carries
// a valid operator.kill kill_id. The kill row must be resolved from the Goal's own event FIRST and
// independently: B is taken over and stopped within budget without ever awaiting the hung listing
// (C4-SCH-05, C4-KILL-03, A1 #5 / A2 C-01).
it("R20-01a a hung listIncompleteKills never blocks a Goal whose own stream carries operator.kill", async () => {
  const { pollKillSlot } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["pollKillSlot"]);
  const storeA = r7Store({ events: [RECEIVED, operatorKill(2, KILL)], cursor: 0, goal: { kill_requested: true } });
  const storeB = r7Store({
    events: [RECEIVED, operatorKill(2, KILL_B)],
    cursor: 0,
    goal: { kill_requested: true },
    takeoverEpoch: 2,
  });
  const routed = goalStores({ [GOAL]: storeA, [GOAL_B]: storeB });
  const store = {
    ...routed,
    listKillPending: () => [GOAL_B],
    // The shared resume listing hangs on cold start and never answers.
    listIncompleteKills: () => new Promise<never>(() => undefined),
  };
  const ports = await livePorts(store, killDomain(), "host-r20");
  void pollKillSlot(ports);
  const stopped = await until(() => bStopped(storeB), 1_500);
  expect(stopped, "Goal B must take over and stop although the incomplete-kill listing never answers").toBe(true);
  expect(storeB.calls.takeOvers).toEqual([{ goalId: GOAL, killId: KILL_B, taker: "host-r20" }]);
  expect(storeB.state.cursor).toBeGreaterThanOrEqual(2);
}, 4_000);

// R20-01b: resumeIncomplete tracks each kill_id concurrently. kill_1 stalls without blocking kill_2,
// and a later scan does not duplicate the still-in-flight kill_1 (A2 Imp #1, C4-KILL-04).
it("R20-01b a stalled resumeKill neither blocks another kill nor is duplicated by a later scan", async () => {
  const { resumeIncomplete } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["resumeIncomplete"]);
  const resumed: string[] = [];
  let release1: () => void = () => undefined;
  const stall1 = new Promise<void>((resolve) => { release1 = resolve; });
  const store = {
    listIncompleteKills: () => [
      { kill_id: "kill-1", registered_at: "2026-11-28T11:59:58.000Z" },
      { kill_id: "kill-2", registered_at: "2026-11-28T11:59:58.000Z" },
    ],
    resumeKill: (killId: string) => {
      resumed.push(killId);
      return killId === "kill-1" ? stall1 : Promise.resolve();
    },
  };
  const now = Date.parse("2026-11-28T12:00:05.000Z");
  void resumeIncomplete(store, now);
  await flushTicks(12);
  expect(resumed, "kill_2 must be resumed although kill_1 is still stalled").toContain("kill-2");
  expect(resumed.filter((id) => id === "kill-1"), "kill_1 issued once").toHaveLength(1);
  // A second scan while kill_1 is still in flight must not re-issue it.
  void resumeIncomplete(store, now);
  await flushTicks(12);
  expect(resumed.filter((id) => id === "kill-1"), "the in-flight kill_1 is deduplicated across scans").toHaveLength(1);
  release1();
  await flushTicks(12);
});

// R20-02: the guard submits revokeLease(g, e1); while that receipt is in flight a same-host kill
// takeover acquires and records e2. SIGTERM closes new claims, then the old revoke receipt arrives.
// The receipt answers for (g, e1) only: it must not delete the newer held epoch e2, and shutdown
// release must still find and return (g, e2) before a clean exit 0 (A1 #2, C4-SHUT-01, C2-LEASE-03/04).
it("R20-02 a late revokeLease receipt of a superseded epoch never orphans the newer kill-takeover epoch", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const base = r7Store({ events: [RECEIVED], cursor: 1 });
  let answerRevoke: (value: { epoch: number }) => void = () => undefined;
  const revokeEpochs: number[] = [];
  const released: number[] = [];
  const store = {
    ...base,
    revokeLease(_goal: string, _holder: string, epoch: number) {
      revokeEpochs.push(epoch);
      // The receipt of the revoked epoch is still on the wire.
      return new Promise<{ epoch: number }>((resolve) => { answerRevoke = resolve; });
    },
    async releaseLease(goal: string, holder: string, epoch: number) {
      released.push(epoch);
      return base.releaseLease(goal, holder, epoch);
    },
  };
  let guardArmed = false;
  const domain = {
    ...killDomain(),
    detectRunaway() {
      // The establishing advance must fold without climbing the ladder. The explicit check below arms it.
      if (!guardArmed) return null;
      return { level: "revoke_lease", detector: "silent", observed: 1, threshold: 1 };
    },
  };
  const ports = await livePorts(store, domain, "host-r20");
  const host = createOrchestrationHost(ports);
  // Populate the fold and hold epoch 1.
  await ports.advanceGoal(GOAL);
  guardArmed = true;
  await flushTicks(8);
  expect(ports.heldLeaseEpoch(GOAL)).toBe(1);
  // The guard ladder climbs to revoke_lease and submits revokeLease(g, e1), still unanswered.
  void ports.detectRunaway();
  const revoking = await until(() => revokeEpochs.length >= 1, 2_000);
  expect(revoking, "the guard must reach the revoke_lease rung").toBe(true);
  expect(revokeEpochs[0]).toBe(1);
  // Same-host kill takeover acquires and records epoch 2 while revokeLease(e1) is in flight.
  await ports.takeOverForKill(GOAL, KILL, "host-r20");
  expect(ports.heldLeaseEpoch(GOAL)).toBe(2);
  expect(base.leaseOf(GOAL)).toBe(2);
  // SIGTERM closes new claims; only then does the old revoke receipt arrive.
  ports.stopClaiming();
  answerRevoke({ epoch: 2 });
  await flushTicks(20);
  const result = await host.shutdown();
  expect(result.exitCode, "the newer epoch is returned, so the exit is clean").toBe(0);
  expect(base.leaseOf(GOAL), "the stale revoke receipt may not orphan the newer held epoch").toBeUndefined();
  expect(released, "shutdown release still finds and returns (g, e2)").toContain(2);
}, 8_000);

// R20-03a: SIGTERM arrives while renewLease is in flight; the renewal then answers false. The
// shutdown gate must be re-checked before acquireLease: a closed gate aborts without starting a new
// acquisition (A1 #3 / A2 C-03, C4-SHUT-01, C2-LEASE-04).
it("R20-03a a renewLease answering false after SIGTERM never falls through to acquireLease", async () => {
  const base = r7Store({ events: [RECEIVED], cursor: 0 });
  let acquireCalls = 0;
  let answerRenew: (value: boolean) => void = () => undefined;
  const store = {
    ...base,
    acquireLease(goal: string, holder: string, ttl?: number) {
      acquireCalls += 1;
      return base.acquireLease(goal, holder, ttl);
    },
    renewLease() {
      return new Promise<boolean>((resolve) => { answerRenew = resolve; });
    },
  };
  const ports = await livePorts(store, killDomain(), "host-r20");
  // The first renewal acquires epoch 1 (nothing held yet).
  ports.renewLease(GOAL);
  await flushTicks(6);
  expect(ports.heldLeaseEpoch(GOAL)).toBe(1);
  expect(acquireCalls).toBe(1);
  // A second renewal of epoch 1 is in flight.
  ports.renewLease(GOAL);
  await flushTicks(6);
  // SIGTERM closes the gate; only then does the in-flight renewal answer false.
  ports.stopClaiming();
  answerRenew(false);
  await flushTicks(12);
  expect(acquireCalls, "no acquireLease may start after the shutdown gate closed").toBe(1);
});

// R20-03b: a transient settlement error enters backoff; SIGTERM lands during the backoff; the wake
// must re-check the gate immediately before dispatching completeCommand/failCommand, leaving the
// claim unconfirmed rather than firing a post-shutdown store write (A1 #3 / A2 C-03, C4-SHUT-01).
it("R20-03b a settlement backoff waking after SIGTERM dispatches no second store write", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  let completeCalls = 0;
  let claimed = false;
  const command = { goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok-shut", task_id: TASK };
  const host = createOrchestrationHost({
    holder: "host-r20",
    claim: (lane: string) => {
      if (lane !== "stop" || claimed) return undefined;
      claimed = true;
      return command;
    },
    runningCount: () => 0,
    execute: async () => ({ kind: "complete", drafts: [] }),
    recover: () => Promise.resolve({ kind: "complete", drafts: [] }),
    cleanup: () => ({ confirmed_gone: true }),
    confirmGone: () => true,
    completeCommand: () => {
      completeCalls += 1;
      if (completeCalls === 1) {
        // SIGTERM lands during the transient-error backoff (a macrotask before the backoff wake).
        setImmediate(() => host.closeClaims());
        return Promise.reject(coded("StoreUnavailable"));
      }
      return Promise.resolve({ ok: true });
    },
    failCommand: async () => ({ ok: true }),
    listGoalsToAdvance: () => [],
    writeHeartbeat() {},
    listKillPending: () => [],
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() { return []; },
    resumeKill() {},
    onExecutorError: () => {},
    scheduleTimer: () => () => {},
  } as never);
  host.doorbell();
  await flushTicks(40);
  expect(completeCalls, "no second completeCommand after the gate closed during backoff").toBe(1);
  host.closeClaims();
});

// R20-03c: once a recovery pass has been refused and a backoff deadline scheduled, active poll ticks
// and doorbells must not trigger the next settlement attempt before that deadline (A1 Imp #4).
it("R20-03c poll ticks and doorbells never jump a claim's settlement-recovery backoff deadline", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const timers: Array<{ delay: number; fire: () => void; cancelled: boolean }> = [];
  const scheduleTimer = (delay: number, fire: () => void) => {
    const timer = { delay, fire, cancelled: false };
    timers.push(timer);
    return () => { timer.cancelled = true; };
  };
  let now = 1_000_000;
  let failCalls = 0;
  let claimed = false;
  const command = { goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok-backoff", task_id: TASK };
  const host = createOrchestrationHost({
    holder: "host-r20",
    claim: (lane: string) => {
      if (lane !== "stop" || claimed) return undefined;
      claimed = true;
      return command;
    },
    runningCount: () => 0,
    execute: async () => ({ kind: "dead", error: "stop failed", error_code: "executor_failed" }),
    recover: () => Promise.resolve({ kind: "complete", drafts: [] }),
    assertLive: async () => ({ live: true, kill_requested: false, goal_terminal: false, stop_requested: false }),
    failCommand: () => {
      failCalls += 1;
      return Promise.reject(coded("InvalidEvent"));
    },
    completeCommand: async () => ({ ok: true }),
    listGoalsToAdvance: () => [],
    writeHeartbeat() {},
    listKillPending: () => [],
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() { return []; },
    resumeKill() {},
    onExecutorError: () => {},
    scheduleTimer,
    nowMs: () => now,
  } as never);
  host.doorbell();
  await flushTicks(40);
  expect(failCalls).toBe(1);
  // The first recovery pass runs on its own timer (the timer IS the scheduled deadline).
  timers[0]!.fire();
  await flushTicks(40);
  expect(failCalls).toBe(2);
  // A backoff deadline is now scheduled; doorbells and ticks before it must not retry.
  host.doorbell();
  host.tick(now);
  await flushTicks(40);
  expect(failCalls, "tick/doorbell during backoff must not dispatch a settlement write").toBe(2);
  // At/after the deadline the next attempt goes through.
  now += 10_000;
  host.doorbell();
  await flushTicks(40);
  expect(failCalls).toBe(3);
  host.closeClaims();
});

const OUTBOX_D = "o_01ARZ3NDEKTSV4RRFFQ69G5FDV";
const OUTBOX_E = "o_01ARZ3NDEKTSV4RRFFQ69G5FEV";

/** A `stop_worker` claim as C2 hands it out. */
const stopCommand = (outboxId: string, token: string) => ({
  goal_id: GOAL,
  goalId: GOAL,
  kind: "stop_worker",
  attempts: 1,
  outbox_id: outboxId,
  claim_token: token,
  task_id: TASK,
});

interface StopLaneHost {
  doorbell(): void;
  tick(nowMs: number): unknown;
  closeClaims(): void;
}
interface StopLanePorts {
  runningCount(lane: "normal" | "stop"): number;
}

/** A live host over the stop lane with the real slot accounting of the live ports (maxWorkers 2 → 4 stop slots). */
async function stopLaneHost(store: unknown): Promise<{
  host: StopLaneHost;
  ports: StopLanePorts;
  executeCalls(): number;
  slotsAtExecute: number[];
}> {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const { buildLiveHostPorts } = await importAllOrFail("src/orchestration/application/live-host-ports.ts", ["buildLiveHostPorts"]);
  let host: StopLaneHost | undefined;
  let executeCalls = 0;
  const slotsAtExecute: number[] = [];
  const ports = buildLiveHostPorts(
    {
      store,
      executors: {
        get(kind: string) {
          return {
            kind,
            hard_deadline_ms: 60_000,
            async execute() {
              executeCalls += 1;
              slotsAtExecute.push(ports.runningCount("stop"));
              return { kind: "dead", error: "stop failed", error_code: "executor_failed" };
            },
            async recover() {
              return { kind: "dead", error: "stop failed" };
            },
            async cleanup() {
              return { confirmed_gone: true };
            },
          };
        },
      },
      faults: { hit() {}, async pause() {} },
      machine: killDomain(),
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p20", system: "s", user: "u" }; } },
      holder: "host-r20",
      maxWorkers: 2,
      timeScale: 1,
    },
    { wake: () => { host?.doorbell(); }, unsubs: [] },
  );
  host = createOrchestrationHost(ports) as StopLaneHost;
  return { host, ports: ports as unknown as StopLanePorts, executeCalls: () => executeCalls, slotsAtExecute };
}

/** r7Store claiming by kind, each `claimCommands` call shifting the next batch of stop commands. */
function stopBatches(base: R7Store, batches: ReturnType<typeof stopCommand>[][]) {
  return {
    claimCommands(input: { kinds: readonly string[]; limit: number }) {
      base.calls.claimCommands.push({ kinds: input.kinds, limit: input.limit });
      if (input.kinds.includes("stop_worker")) return Promise.resolve(batches.shift() ?? []);
      return Promise.resolve([]);
    },
  };
}

// R20-04: all four reserved stop slots are held by claims whose settlement receipts never answer.
// The execution deadline was cancelled before the write, so nothing re-checks the claim. Once C2
// expires/reclaims those claims, an independent bounded liveness probe on the tick must free ONLY
// the local execution slots so a fifth stop_worker is claimed and executed (A1 #4 / A2 C-02,
// C4-DSP-01/03, C4-KILL-01, C2-CMD-07).
it("R20-04 saturated stop slots with never-settling receipts recover when C2 expires the claims", async () => {
  const base = r7Store({ events: [RECEIVED], cursor: 0 });
  const expired = new Set<string>();
  const store = {
    ...base,
    ...stopBatches(base, [
      [stopCommand(OUTBOX, "tok-1"), stopCommand(OUTBOX_B, "tok-2"), stopCommand(OUTBOX_C, "tok-3"), stopCommand(OUTBOX_D, "tok-4")],
      [stopCommand(OUTBOX_E, "tok-5")],
    ]),
    failCommand(outboxId: string, token: string, failure: unknown) {
      if (token === "tok-5") return base.failCommand(outboxId, token, failure);
      // The first four settlement receipts never answer (a hung write, not a rejection).
      return new Promise<never>(() => undefined);
    },
    async assertCommandLive(outboxId = "", token = "") {
      if (expired.has(token)) return { live: false, kill_requested: false, goal_terminal: false, stop_requested: false };
      return base.assertCommandLive(outboxId, token);
    },
  };
  const { host, ports, executeCalls, slotsAtExecute } = await stopLaneHost(store);
  host.doorbell();
  await flushTicks(80);
  expect(slotsAtExecute.slice(0, 4), "the four claims really saturate the reserved stop lane").toEqual([1, 2, 3, 4]);
  expect(ports.runningCount("stop")).toBe(4);
  // C2 expires/reclaims the four claims; a tick triggers the independent claim-liveness probe.
  for (const token of ["tok-1", "tok-2", "tok-3", "tok-4"]) expired.add(token);
  host.tick(Date.now());
  await flushTicks(80);
  expect(executeCalls(), "a fifth stop_worker is claimed once the local stop slots reclaim").toBe(5);
  expect(slotsAtExecute, "the next kill's stop_worker starts only after a slot recovered").toEqual([1, 2, 3, 4, 1]);
  expect(ports.runningCount("stop"), "the execution slots of the expired claims recover").toBe(0);
  host.closeClaims();
});

/** A live stop-lane host whose `failCommand` receipts are captured, for retry-cadence assertions. */
async function stopRetryHost(execute: () => Promise<unknown>, cleanupGone: boolean) {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const failures: Array<{ retry_in_ms?: number; error?: string }> = [];
  let claimed = false;
  const command = { goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok-cadence", task_id: TASK };
  const host = createOrchestrationHost({
    holder: "host-r20",
    claim: (lane: string) => {
      if (lane !== "stop" || claimed) return undefined;
      claimed = true;
      return command;
    },
    runningCount: () => 0,
    execute,
    recover: () => Promise.resolve({ kind: "complete", drafts: [] }),
    cleanup: () => ({ confirmed_gone: cleanupGone }),
    confirmGone: () => cleanupGone,
    failCommand: (_outbox: string, _token: string, failure: { retry_in_ms?: number; error?: string }) => {
      failures.push(failure);
      return Promise.resolve({ ok: true, state: "pending" });
    },
    completeCommand: async () => ({ ok: true }),
    listGoalsToAdvance: () => [],
    writeHeartbeat() {},
    listKillPending: () => [],
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() { return []; },
    resumeKill() {},
    onExecutorError: () => {},
    scheduleTimer: () => () => {},
  } as never);
  return { host: host as StopLaneHost, failures };
}

// R20-05a: the live host accepts an arbitrary finite executor delay_ms, but a non-terminal
// stop_worker retry MUST always write retry_in_ms 200 (C4-DSP-03/07, C4-KILL-02; A2 C-04).
it("R20-05a a stop_worker executor retry always writes retry_in_ms 200", async () => {
  const { host, failures } = await stopRetryHost(async () => ({ kind: "retry", error: "still stopping", delay_ms: 7_777 }), true);
  host.doorbell();
  await flushTicks(40);
  expect(failures).toHaveLength(1);
  expect(failures[0]!.retry_in_ms, "stop_worker retry cadence is fixed at 200 ms, not the executor's delay").toBe(200);
  host.closeClaims();
});

// R20-05b: a stop_worker that completes while cleanup is still unconfirmed retries at 200 ms, never
// the 5000 ms start_worker/run_review spawn-anomaly cadence (C4-DSP-08 applies only to those kinds).
it("R20-05b a stop_worker complete with unconfirmed cleanup retries at 200 ms, not 5000", async () => {
  const { host, failures } = await stopRetryHost(async () => ({ kind: "complete", drafts: [] }), false);
  host.doorbell();
  await flushTicks(40);
  expect(failures).toHaveLength(1);
  expect(failures[0]!.error).toBe("command.cleanup_unconfirmed");
  expect(failures[0]!.retry_in_ms, "unconfirmed-cleanup stop_worker retry is 200 ms").toBe(200);
  host.closeClaims();
});

/** `goal.received` whose limits_snapshot fixes the given guard thresholds (C3-SM-05). */
const receivedWith = (limits: Record<string, unknown>): R7Event =>
  event(1, "goal.received", {
    objective: "fix the off-by-one",
    budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
    limits_snapshot: { turn_timeout_ms: 5_000, turn_token_reserve: 60_000, ...limits },
  });

// R20-06a: a delivery_count breach whose event the persisted cursor already passed is a stale
// exceeded receipt from an overlapping same-epoch track. Under the Goal row lock the emergency
// transaction must re-verify currentCursor < targetEvent.seq before any dead-letter / internal_error
// stop; an already-consumed event is a noop (A1 #6, C4-SCH-02/03, C4-GRD-02, C2-GUARD-01, C2-TX-02).
it("R20-06a an exceeded receipt for an already-consumed event writes no dead-letter and no emergency stop", async () => {
  const { advanceGoal } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["advanceGoal"]);
  const events = [receivedWith({ guard_delivery_max: 1 }), event(2, "worker.output", { task_id: TASK })];
  const deadLetters: unknown[] = [];
  const appended: string[] = [];
  const cursors: number[] = [];
  const store = {
    readEvents(_goalId: string, fromSeq: number) {
      return events.filter((row) => row.goal_seq >= fromSeq);
    },
    // The second delivery of seq 2 is over the Goal's limit of 1: an exceeded receipt.
    noteDelivery(_goalId: string, _seq: number) {
      return { count: 2 };
    },
    observeLoop() {
      return undefined;
    },
    readEmergencyFacts() {
      return { open_worker_tasks: [], active_timer_keys: [] };
    },
    // R21-01: the persisted cursor is read through a frozen GoalTx (withGoalTx), not through a
    // non-frozen EmergencyTx.getCursor. Another advance of the same epoch already consumed seq 2.
    withGoalTx(_goalId: string, run: (tx: Record<string, unknown>) => unknown) {
      return run({ getCursor: () => 2 });
    },
    withEmergencyTx(_goalId: string, run: (tx: Record<string, unknown>) => unknown) {
      return run({
        deadLetter: (row: unknown) => { deadLetters.push(row); },
        enqueue: () => {},
        append: (draft: { type: string }) => { appended.push(draft.type); return { ...draft, goal_seq: 3 }; },
        writeProjection: () => {},
        writeCursor: (cursor: number) => { cursors.push(cursor); },
      });
    },
  };
  const head = { goal_id: GOAL, cursor: 0, last_seq: 2, kill_requested: false, limits: { guard_delivery_max: 1 } };
  const machine = {
    rehydrate: () => ({}),
    step: (state: unknown) => ({ state, effects: [] }),
    project: () => ({}),
    emergencyStop: () => [],
  };
  const outcome = await advanceGoal(head as never, store as never, machine as never);
  expect(deadLetters, "an already-consumed event is never dead-lettered").toEqual([]);
  expect(appended.filter((type) => type === "goal.stopped"), "no internal_error emergency stop").toEqual([]);
  expect(cursors, "no emergency cursor write").toEqual([]);
  expect(outcome).toMatchObject({ cursor: 0, stale: true });
});

// R20-06b: the live kill slot prepares a batch from a stale pre-lock cursor (0) while the persisted
// cursor already passed the event (2) — the same-epoch overlap where the other track consumed it.
// The exceeded receipt is stale: the frozen re-verification reads the persisted cursor through a
// GoalTx BEFORE the emergency transaction and writes 0 dead-letter and 0 internal_error (A1 #6).
it("R20-06b the live kill slot's stale exceeded receipt writes no dead-letter and no internal_error", async () => {
  const backlog = [receivedWith({ guard_delivery_max: 1 }), event(2, "worker.output", { task_id: TASK })];
  const base = r7Store({ events: backlog, cursor: 2, deliveryCounts: [2] });
  let goalTxReads = 0;
  const store = {
    ...base,
    // Only the original backlog is visible: this case checks the stale-receipt decision, not the
    // catch-up of events an (incorrect) emergency stop would append.
    readEvents(_goal: string, afterSeq = 0, limit = 500) {
      return Promise.resolve(backlog.filter((row) => row.goal_seq > afterSeq).slice(0, Math.min(limit, 500)));
    },
    withGoalTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      goalTxReads += 1;
      // R21-01: only the batch-preparation read is stale (another track's pre-commit cursor 0). The
      // persisted cursor is 2; the frozen re-verification read (a later GoalTx) sees the truth.
      const stalePrep = goalTxReads === 1;
      return base.withGoalTx(goal, lease, (tx: Record<string, unknown>) => run(stalePrep ? { ...tx, getCursor: () => 0 } : tx), signal);
    },
  };
  const ports = await livePorts(store, killDomain(), "host-r20");
  ports.renewLease(GOAL);
  await flushTicks(6);
  const epoch = ports.heldLeaseEpoch(GOAL);
  expect(epoch).toBe(1);
  await ports.advance(GOAL, epoch, KILL);
  await flushTicks(30);
  expect(base.state.deadLetters, "the consumed event is never dead-lettered").toEqual([]);
  expect(
    base.state.events.filter((row) => row.type === "goal.stopped" && (row.payload as { reason?: string })?.reason === "internal_error"),
    "no internal_error emergency stop from a stale exceeded receipt",
  ).toEqual([]);
  expect(base.state.cursor, "the persisted cursor is not regressed by a stale emergency write").toBe(2);
  expect(base.violations).toEqual([]);
}, 6_000);
