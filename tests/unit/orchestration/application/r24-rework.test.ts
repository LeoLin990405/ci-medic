// R24 rework: bounded abortable claim pulls with generation-fenced late receipts, bounded kill
// takeover + post-stop head reads, pinned-epoch guard catch-up across every await, persisted
// command rearm verification before Goal-scope disposal + per-instance probe tokens, truly-bounded
// resumeKill concurrency, and the complete frozen C5 runtime config (A1 #1-#6, A2 C-01..C-05 at
// f8fbc52).
import { formalAllowedTools, formalDetectRunaway, fakeExecutorFactoryEntries, flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { afterEach, expect, it, vi } from "vitest";
import { buildLiveHostPorts } from "../../../../src/orchestration/application/live-host-ports.js";
import { wireLiveHost } from "../../../../src/orchestration/application/host.js";
import { resolveUpstreamPorts } from "../../../../src/orchestration/application/upstream.js";
import { pollKillSlot, resumeIncomplete } from "../../../../src/orchestration/application/scheduler.js";
import { GOAL, KILL, OUTBOX, TASK } from "./r7-ids.js";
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

function livePorts(store: unknown, holder = "host-r24", extra: Record<string, unknown> = {}) {
  return buildLiveHostPorts(
    {
      store,
      executors: wireTestRegistry(),
      faults: { hit() {}, async pause() {} },
      machine: killDomain(),
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p24", system: "s", user: "u" }; } },
      holder,
      timeScale: 1,
      ...extra,
    } as never,
    { wake: () => undefined, unsubs: [] },
  );
}

// R24-01: the first claimCommands of an empty stop lane never settles (a dropped link). The bounded
// pull must abort its signal and release the pre-allocated stop slots ONCE at the timeout, so a
// recovered store's next poll/doorbell claims a fresh stop_worker. A late receipt of the timed-out
// pull must never double-decrement the lane nor leak slots (A1 #1 / A2 C-02, C4-DSP-01, C4-KILL-01).
it("R24-01 a hung first stop claim times out, frees the lane and a recovered store claims the new stop_worker", async () => {
  const stopRow = (n: number, outbox: string) => ({
    goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1,
    outbox_id: outbox, claim_token: `tok${n}`, task_id: TASK,
  });
  let stopCall = 0;
  const signals: Array<{ aborted?: boolean } | undefined> = [];
  let resolveFirst!: (rows: unknown[]) => void;
  const first = new Promise<unknown[]>((resolve) => { resolveFirst = resolve; });
  const completed: string[] = [];
  const store = {
    claimCommands(input: { kinds: readonly string[]; signal?: { aborted?: boolean } }) {
      if (input.kinds[0] === "stop_worker") {
        stopCall += 1;
        signals.push(input.signal);
        if (stopCall === 1) return first;
        if (stopCall === 2) return Promise.resolve([stopRow(2, OUTBOX)]);
        return Promise.resolve([]);
      }
      return Promise.resolve([]);
    },
    // R27-01 shape: the late receipt of the timed-out pull is verified by C2's fence, which still
    // honours tok9. Without a fence a late receipt cannot be vouchsafed and is dropped.
    assertCommandLive(_outboxId: string, token: string) {
      return Promise.resolve({ live: token === "tok9", kill_requested: false, goal_terminal: false, stop_requested: false });
    },
    completeCommand(_o: string, token: string) {
      completed.push(token);
      return Promise.resolve({ ok: true });
    },
  };
  const ports = livePorts(store, "host-r24", { timeScale: 0.05, maxWorkers: 2 });
  // The empty stop lane pre-allocates all its slots into the first (hung) pull.
  expect(ports.claim("stop")).toBeUndefined();
  expect(stopCall).toBe(1);
  // The bounded pull (5000 ms * 0.05 = 250 ms) aborts and releases the lane once.
  await sleep(320);
  expect(signals[0]?.aborted, "the hung claim is aborted at its timeout").toBe(true);
  // The recovered store's next claim pulls a fresh stop_worker; its async receipt lands after a flush.
  ports.claim("stop");
  await flushTicks(8);
  expect(stopCall).toBe(2);
  const fresh = ports.claim("stop");
  expect(fresh?.claim_token).toBe("tok2");
  await ports.completeCommand(OUTBOX, "tok2", []);
  ports.releaseClaim(fresh!);
  expect(completed).toEqual(["tok2"]);
  // The timed-out pull's late receipt arrives: it must not double-decrement nor leak slots. With
  // capacity free it is accepted within the lane limit and is claimable without a new store call.
  resolveFirst([stopRow(9, "o_01ARZ3NDEKTSV4RRFFQ69G5FBV")]);
  await flushTicks(12);
  const late = ports.claim("stop");
  expect(late?.claim_token, "the late still-live claim is accepted within capacity").toBe("tok9");
  expect(stopCall, "no extra pull was needed for the accepted late claim").toBe(2);
  await ports.completeCommand("o_01ARZ3NDEKTSV4RRFFQ69G5FBV", "tok9", []);
  ports.releaseClaim(late!);
  // The lane is healthy: a further empty pull runs (no permanent block, no negative slot count).
  expect(ports.claim("stop")).toBeUndefined();
  await flushTicks(8);
  expect(stopCall).toBe(3);
  expect(ports.runningCount("stop")).toBe(0);
}, 8_000);

const stoppedRows = (base: { state: { events: R7Event[] } }): R7Event[] =>
  base.state.events.filter((row) => row.type === "goal.stopped");

// R24-02a: the first takeOverForKill receipt hangs (a dropped link). The bounded, abortable takeover
// must time out, drop its in-flight slot and let a later scan retry lease ownership once the store
// recovers, completing the kill. A late receipt of the timed-out takeover never lowers the held
// epoch (A1 #2 / A2 C-01, C4-SCH-05, C2-LEASE-03).
it("R24-02a a hung first takeOverForKill times out and a recovered later scan completes the kill", async () => {
  const base = r7Store({
    events: [event(1, "goal.received", { objective: "g", tenant_id: "default" }), event(2, "operator.kill", { kill_id: KILL })],
    cursor: 1,
    goal: { kill_requested: true },
    killPending: [{ goal_id: GOAL, kill_id: KILL, lease_holder: "host-old" }],
    leaseHeldBy: { [GOAL]: "host-old" },
  });
  let recovered = false;
  const takeoverSignals: Array<{ aborted?: boolean } | undefined> = [];
  const lateResolvers: Array<(v: { epoch: number }) => void> = [];
  const store = {
    ...base,
    takeOverForKill(goal: string, killId: string, taker: string, opts?: { signal?: { aborted?: boolean } }) {
      takeoverSignals.push(opts?.signal);
      if (recovered) return base.takeOverForKill(goal, killId, taker);
      let resolve!: (v: { epoch: number }) => void;
      const pending = new Promise<{ epoch: number }>((res) => { resolve = res; });
      lateResolvers.push(resolve);
      return pending;
    },
  } as unknown as R7Store;
  const ports = livePorts(store, "host-r24", { timeScale: 0.05 });
  // The first scan's takeover receipts hang past the bounded wait; the kill cannot commit yet.
  await pollKillSlot(ports as never);
  await flushTicks(20);
  expect(takeoverSignals.length).toBeGreaterThanOrEqual(1);
  expect(takeoverSignals[0]?.aborted, "the hung takeover is aborted at its timeout").toBe(true);
  expect(stoppedRows(base)).toHaveLength(0);
  // The store recovers: a fresh scan takes over on a new epoch and commits the kill stop.
  recovered = true;
  await pollKillSlot(ports as never);
  await flushTicks(30);
  expect(stoppedRows(base), "the recovered scan completes the kill").toHaveLength(1);
  expect(base.state.cursor).toBeGreaterThanOrEqual(3);
  const heldAfter = ports.heldLeaseEpoch(GOAL);
  expect(heldAfter).toBeDefined();
  // A late receipt of a timed-out takeover answers for an older epoch: it never lowers the held one.
  for (const resolve of lateResolvers) resolve({ epoch: 0 });
  await flushTicks(20);
  expect(ports.heldLeaseEpoch(GOAL), "a late older takeover receipt never lowers the held epoch").toBe(heldAfter);
  expect(base.violations).toEqual([]);
}, 8_000);

// R24-02b: the kill batch returns no batch state (a delivery receipt is unavailable, scanDeliveries
// "missing"), so advanceBatchUnlocked reads the Goal row again via the post-batch headForGoal. That
// read hangs. The bounded kill-track read must time out, fence the epoch and recover via takeover so
// killAdvancing clears and a later scan still works (A1 #2, C4-SCH-05, C4-KILL-03).
it("R24-02b a hung post-batch headForGoal on the kill track times out, clears killAdvancing and recovers", async () => {
  const base = r7Store({
    events: [event(1, "goal.received", { objective: "g", tenant_id: "default" }), event(2, "operator.kill", { kill_id: KILL })],
    cursor: 1,
    goal: { kill_requested: true },
  });
  let txCalls = 0;
  let headHangs = 0;
  const store = {
    ...base,
    // No delivery receipt: the kill batch yields no state and falls through to the post-batch head.
    noteDelivery: () => undefined,
    withGoalTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      txCalls += 1;
      // Call #1 is the pre-commit head; call #2 is the post-batch headForGoal under test.
      if (txCalls === 2) {
        headHangs += 1;
        return new Promise<unknown>(() => {});
      }
      return base.withGoalTx(goal, lease, run, signal);
    },
  } as unknown as R7Store;
  const ports = livePorts(store, "host-r24", { timeScale: 0.05 });
  const kill = ports.advance(GOAL, undefined, KILL);
  const outcome = await Promise.race([Promise.resolve(kill).then(() => "done"), sleep(1_500).then(() => "hung")]);
  expect(outcome, "the kill advance recovers instead of hanging on the post-batch head").toBe("done");
  expect(headHangs).toBe(1);
  // killAdvancing cleared: a second kill scan does real work (reads the stream again).
  const readsBefore = base.calls.readEvents.length;
  await ports.advance(GOAL, undefined, KILL);
  await flushTicks(20);
  expect(base.calls.readEvents.length, "the next kill scan is not short-circuited by a stuck killAdvancing").toBeGreaterThan(readsBefore);
  expect(base.violations).toEqual([]);
}, 8_000);

// R24-03: a guard catch-up already INSIDE the stop level pauses on its lease renewal. A kill then
// quarantines the chain (bumping the generation) and takes over on a newer epoch. When the paused
// guard wakes it must write 0 events — it may not adopt the newer kill epoch from `held` and append
// guard.escalated on it (A1 #3, C4-SCH-01/05, C4-GRD-03, C2-LEASE-02/03).
it("R24-03 a guard paused inside the stop level writes 0 events after a kill quarantine + takeover", async () => {
  const base = r7Store({
    events: [
      event(1, "goal.received", { objective: "g", tenant_id: "default" }),
      event(2, "guard.escalated", { level: "revoke_lease", detector: "silent", observed: 1, threshold: 1, task_id: null, turn_id: null }),
    ],
    cursor: 2,
  });
  let hangRenew = false;
  let notifyHung: () => void = () => {};
  const hung = new Promise<void>((resolve) => { notifyHung = resolve; });
  let releaseRenew: () => void = () => {};
  const renewGate = new Promise<void>((resolve) => { releaseRenew = resolve; });
  const store = {
    ...base,
    renewLease(goal: string, holder: string, epoch: number) {
      if (hangRenew) {
        notifyHung();
        return renewGate.then(() => base.renewLease(goal, holder, epoch));
      }
      return base.renewLease(goal, holder, epoch);
    },
  } as unknown as R7Store;
  let guardArmed = false;
  let hitOnce = true;
  const machine = {
    ...killDomain(),
    detectRunaway() {
      // R36-03 evaluates this during the establishing advance. Stay quiet until the paused climb below.
      if (!guardArmed || !hitOnce) return null;
      hitOnce = false;
      return { detector: "repeat_tool_signature", level: "stop", observed: 1, threshold: 1, task_id: null, turn_id: null };
    },
  };
  const ports = livePorts(store, "host-r24", { timeScale: 0.05, machine });
  ports.renewLease(GOAL);
  await flushTicks(6);
  await ports.advanceGoal(GOAL);
  await flushTicks(20);
  expect(base.state.cursor).toBe(2);
  guardArmed = true;
  // The guard climbs to the stop level and pauses on its renewal (already inside the level).
  hangRenew = true;
  const guard = ports.detectRunaway();
  void guard.catch(() => {});
  await hung;
  // The kill quarantines the hung chain (bumps the generation) and takes over on a newer epoch.
  base.commitEvents([event(3, "operator.kill", { kill_id: KILL })]);
  const kill = ports.advance(GOAL, undefined, KILL);
  void kill.catch(() => {});
  await flushTicks(40);
  await sleep(80);
  expect(stoppedRows(base), "the kill stop commits on the newer epoch").toHaveLength(1);
  // Release the paused guard: it wakes on the post-kill epoch but must write nothing.
  releaseRenew();
  await flushTicks(60);
  await sleep(40);
  const stopEscalations = base.state.events.filter(
    (row) => row.type === "guard.escalated" && (row.payload as { level?: string }).level === "stop",
  );
  expect(stopEscalations, "the detached old-epoch guard writes 0 stop escalations").toHaveLength(0);
  expect(base.violations).toEqual([]);
}, 8_000);

const LIVE_FACTS = { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };

function hostBase(overrides: Record<string, unknown>) {
  return {
    holder: "host-r24",
    runningCount: () => 0,
    recover: () => Promise.resolve({ kind: "complete", drafts: [] }),
    assertLive: () => LIVE_FACTS,
    releaseClaim: () => {},
    listGoalsToAdvance: () => [],
    writeHeartbeat() {},
    listKillPending: () => [],
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() { return []; },
    resumeKill() {},
    onExecutorError: () => {},
    scheduleTimer: () => () => {},
    ...overrides,
  };
}

// R24-04a: C2 rearms a done stop_worker back to pending (rearm_count + 1) BEFORE the new claim reaches
// this host. The terminal Goal scope and its review copy must NOT dispose on the stale local `done`;
// the persisted state/rearm is authoritative. They stay held until the re-armed stop_worker is
// claimed, confirmed gone and completed (A1 #4 / A2 C-04, C4-DSP-08/09, C2-CMD-08a[rearm]).
it("R24-04a a rearmed pending stop_worker holds the terminal scope and review copy until it completes", async () => {
  const { createOrchestrationHost } = await import("../../../../src/orchestration/application/host.js");
  const timeline: string[] = [];
  const completed: string[] = [];
  let terminal = false;
  const persisted: Record<string, { state: string; rearm_count: number }> = {};
  const tok1 = { goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok1", task_id: TASK, rearm_count: 0 };
  const tok2 = { ...tok1, claim_token: "tok2", rearm_count: 1 };
  const stopQueue = [tok1];
  let releasePhase1: () => void = () => {};
  const phase1Hold = new Promise<void>((resolve) => { releasePhase1 = resolve; });
  let registered = false;
  const registerOnce = (ctx: { scope: { register: (r: unknown) => void } }) => {
    if (registered) return;
    registered = true;
    ctx.scope.register({ type: "process", id: "p1", end: () => timeline.push("end:p1") });
    ctx.scope.register({ type: "review_scratch", id: "scratch", remove: () => timeline.push("remove:scratch") });
  };
  const host = createOrchestrationHost(hostBase({
    claim: (lane: string) => (lane === "stop" ? stopQueue.shift() : undefined),
    execute: (_cmd: unknown, ctx: { scope: { register: (r: unknown) => void } }) => {
      registerOnce(ctx);
      return Promise.resolve({ kind: "complete", drafts: [] });
    },
    cleanup: () => ({ confirmed_gone: true }),
    confirmGone: () => true,
    completeCommand: (_o: string, token: string) => {
      if (token === "tok1") return phase1Hold.then(() => { completed.push(token); return { ok: true }; });
      completed.push(token);
      return Promise.resolve({ ok: true });
    },
    failCommand: async () => ({ ok: true }),
    readGoalTerminal: () => (terminal ? "stopped" : undefined),
    readPersistedCommand: (outboxId: string) => Promise.resolve(persisted[outboxId]),
  }) as never);
  // tok1 completes done while the Goal is not terminal yet: nothing disposes.
  host.doorbell();
  await flushTicks(20);
  expect(completed).toEqual([]);
  // C2 rearms the same outbox to pending (rearm_count 1); the Goal turns terminal; the stale done
  // receipt then lands. The persisted pending/rearm must hold the scope and the review copy.
  terminal = true;
  persisted[OUTBOX] = { state: "pending", rearm_count: 1 };
  releasePhase1();
  await flushTicks(30);
  expect(completed).toEqual(["tok1"]);
  expect(timeline, "the rearmed pending stop_worker holds the scope and review copy").toEqual([]);
  // The re-armed stop_worker is claimed, confirmed gone and completed. R29-03: a stop scope has an
  // irreducible post-read-rearm window, so it is retained fail-closed even after completion.
  persisted[OUTBOX] = { state: "done", rearm_count: 1 };
  stopQueue.push(tok2);
  host.doorbell();
  await flushTicks(30);
  expect(completed).toEqual(["tok1", "tok2"]);
  expect(timeline, "the stop scope is retained fail-closed after the rearmed command completes").toEqual([]);
  host.closeClaims();
}, 8_000);

// R24-04b: a timed-out liveness probe that settles LATE must not clear a NEWER probe's dedup marker.
// While the newer probe is in flight, a further tick issues no third probe (A1 Imp #2, C4-DSP-01).
it("R24-04b a late probe never clears a newer probe's per-instance dedup token", async () => {
  const { createOrchestrationHost } = await import("../../../../src/orchestration/application/host.js");
  const released: string[] = [];
  const tok = { goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok6", task_id: TASK };
  let claimed = false;
  let probeCalls = 0;
  const probeResolvers: Array<(v: { live: boolean }) => void> = [];
  const host = createOrchestrationHost(hostBase({
    maxWorkers: 2,
    claim: (lane: string) => {
      if (lane === "stop" && !claimed) { claimed = true; return tok; }
      return undefined;
    },
    runningCount: (lane: string) => (lane === "stop" ? 1 : 0),
    execute: () => Promise.resolve({ kind: "complete", drafts: [] }),
    cleanup: () => ({ confirmed_gone: true }),
    confirmGone: () => true,
    completeCommand: () => new Promise<never>(() => {}),
    failCommand: async () => ({ ok: true }),
    assertLive: () => {
      probeCalls += 1;
      let resolve!: (v: { live: boolean }) => void;
      const pending = new Promise<{ live: boolean }>((res) => { resolve = res; });
      probeResolvers.push(resolve);
      return pending;
    },
    releaseClaim: (cmd: { claim_token: string }) => { released.push(cmd.claim_token); },
    readGoalTerminal: () => "stopped",
    timeScale: 0.05,
  }) as never);
  host.doorbell();
  await flushTicks(20);
  // The settlement receipt hangs; the first probe starts and its bounded query times out (250 ms).
  host.tick(Date.now());
  await sleep(300);
  expect(probeCalls).toBe(1);
  // A fresh tick starts probe 2 (its marker is a new instance).
  host.tick(Date.now());
  await flushTicks(10);
  expect(probeCalls).toBe(2);
  // Probe 1 settles LATE (live:true, so the claim stays settling): it must not delete probe 2's marker.
  probeResolvers[0]?.({ live: true });
  await flushTicks(10);
  host.tick(Date.now());
  await flushTicks(10);
  expect(probeCalls, "no third probe while probe 2 is still in flight").toBe(2);
  // Probe 2 answers live:false: the slot is reclaimed and its marker cleared.
  probeResolvers[1]?.({ live: false });
  await flushTicks(10);
  expect(released).toContain("tok6");
  host.closeClaims();
}, 8_000);

// R24-05a: a connection that ignores abort entirely keeps its resumeKill promise unsettled forever.
// R29-04 coalesces per-kill_id: while that one write is still in flight, no later scan stacks a
// second concurrent write for the same kill_id — a genuinely hung connection stays at ONE write,
// never an unbounded stack (A1 #5 / A2 C-03 / A1 Imp #1, C4-KILL-04).
it("R24-05a permanently unsettled resumeKill requests never stack a second write per kill_id", async () => {
  let calls = 0;
  const signals: Array<{ aborted?: boolean } | undefined> = [];
  let now = Date.parse("2026-01-01T00:00:10.000Z");
  const store = {
    listIncompleteKills: () => [{ kill_id: KILL, registered_at: "2026-01-01T00:00:00.000Z" }],
    resumeKill(_killId: string, opts?: { signal?: { aborted?: boolean } }) {
      calls += 1;
      signals.push(opts?.signal);
      return new Promise<void>(() => {});
    },
    timeScale: 0.05,
    nowMs: () => now,
  };
  for (let scan = 0; scan < 10; scan += 1) {
    await resumeIncomplete(store, now);
    now += 70;
    await flushTicks(4);
  }
  expect(calls, "a genuinely hung connection stays at exactly one write per kill_id").toBe(1);
  expect(signals).toHaveLength(1);
  // R28-03: the local wait is 50 ms (timeScale 0.05); the host never cancels a write that C2 has
  // not cancelled — a connection that ignores abort stays unsettled, never host-aborted.
  await sleep(300);
  expect(signals.every((signal) => signal?.aborted === false)).toBe(true);
}, 8_000);

// R24-05b: under real C2 semantics an aborted resumeKill SETTLES (rejects Aborted), freeing its slot.
// After cooldown a recovered store is probed again and completes the kill; in-flight never exceeds
// the cap (A1 #5 / A2 C-03, C4-KILL-01/04).
it("R24-05b an abort that settles the hung resumeKill frees the slot and recovery completes the kill", async () => {
  let calls = 0;
  let recovered = false;
  let completed = 0;
  let settledAborted = 0;
  const signals: Array<{ aborted?: boolean } | undefined> = [];
  let now = Date.parse("2026-01-01T00:00:10.000Z");
  const store = {
    listIncompleteKills: () => [{ kill_id: KILL, registered_at: "2026-01-01T00:00:00.000Z" }],
    resumeKill(_killId: string, opts?: { signal?: { aborted?: boolean; addEventListener?: (type: string, listener: () => void) => void } }) {
      calls += 1;
      signals.push(opts?.signal);
      if (recovered) {
        completed += 1;
        return Promise.resolve({ goal_ids: [GOAL] });
      }
      // R28-03: real C2 settles (Aborted) at its OWN 5s per-Goal budget (250ms at timeScale 0.05),
      // freeing the slot — the host no longer cancels the write.
      const budget = AbortSignal.timeout(250);
      return new Promise<void>((_, reject) => {
        let settled = false;
        const settle = (): void => {
          if (settled) return;
          settled = true;
          settledAborted += 1;
          reject(Object.assign(new Error("aborted"), { code: "Aborted" }));
        };
        budget.addEventListener("abort", settle);
        opts?.signal?.addEventListener?.("abort", settle);
      });
    },
    timeScale: 0.05,
    nowMs: () => now,
  };
  for (let scan = 0; scan < 3; scan += 1) {
    await resumeIncomplete(store, now);
    // The hung write settles (Aborted) at C2's own per-Goal budget, not at the 50ms local wait.
    await sleep(300);
    now += 70;
    await flushTicks(6);
  }
  expect(calls).toBe(3);
  expect(settledAborted, "each hung write settled at C2's own per-Goal budget").toBe(3);
  expect(signals.every((signal) => signal?.aborted === false), "the host never cancels a write inside C2's budget").toBe(true);
  recovered = true;
  await resumeIncomplete(store, now);
  await flushTicks(8);
  expect(calls, "the recovered store is probed again after cooldown").toBe(4);
  expect(completed).toBe(1);
}, 8_000);

// R24-05c (A1 Imp #1): under real C2 Goal row-lock semantics two cursor scans prepared against the
// same unconsumed seq serialize — the second transaction reads the first's committed cursor and
// noteDelivery reports consumed without a second increment. The loose R23-05b double allowed two
// callbacks to enter at once; this strict double proves the no-double-count guarantee legally.
it("R24-05c serialized Goal row locks let a second cursor scan see the first commit (consumed)", async () => {
  const base = r7Store({
    events: [event(1, "goal.received", { objective: "g", tenant_id: "default" }), event(2, "worker.output", { task_id: TASK })],
    cursor: 0,
    rowLock: true,
  });
  await base.acquireLease(GOAL, "h", 1_000);
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let firstNoted: { count: number; consumed: boolean } | undefined;
  let secondCursor: number | undefined;
  let secondNoted: { count: number; consumed: boolean } | undefined;
  const lease = { holder: "h", epoch: 1 };
  const first = base.withGoalTx(GOAL, lease, async (tx) => {
    firstNoted = await base.noteDelivery(GOAL, lease, "scheduler", 2);
    await firstGate;
    await (tx as { advanceCursor: (consumer: string, seq: number) => unknown }).advanceCursor("scheduler", 2);
  });
  // The second scan queues behind the first's row lock; it cannot enter until the first commits.
  const second = base.withGoalTx(GOAL, lease, async (tx) => {
    secondCursor = await (tx as { getCursor: (consumer: string) => Promise<number> }).getCursor("scheduler");
    secondNoted = await base.noteDelivery(GOAL, lease, "scheduler", 2);
  });
  await flushTicks(8);
  expect(firstNoted, "the first scan notes the unconsumed seq").toEqual({ count: 1, consumed: false });
  expect(secondCursor, "the second scan is blocked behind the first's row lock").toBeUndefined();
  releaseFirst();
  await Promise.all([first, second]);
  expect(secondCursor, "the second scan reads the first's committed cursor").toBe(2);
  expect(secondNoted, "the consumed seq is not counted a second time").toEqual({ count: 1, consumed: true });
  expect(base.violations).toEqual([]);
}, 8_000);

// R24-06: a strict C5 double that refuses any runtime config missing a frozen required field
// (C5-FAC-01, C5-LLM-02d, C5-RT-02c). The composition root must wire provider, goalView, secrets,
// logger, promptStore, breakers and clock for pi/scripted, plus turnIndex and a MANDATORY trusted_lock
// for scripted, and forward the test-only base_url to the provider only under NODE_ENV=test.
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
    ContextBuilder: { build: () => ({ prompt_version: "p", system: "s", user: "u" }) },
    AgentRuntimeFactory: {
      create: (kind: string, config: Record<string, unknown>) => {
        requireFields(kind, config);
        capture["runtimeConfig"] = { kind, config };
        return { runtime: { async runTurn() { return {}; } }, start: () => {}, dispose: () => {} };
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
    createPromptStore: () => ({ load: async () => ({ prompt_version: "p", system_template: "s", tool_descriptions: {} }) }),
    createFileTrustedLockReader: () => ({ read: async () => null }),
    createBreakerRegistry: () => ({ forProvider: () => ({ allow: () => true, record: () => {} }) }),
  };
  for (const key of omit) delete reasoning[key];
  return reasoning;
}

function wireStrictC5(reasoning: unknown, runtime: { kind: string; config?: unknown }, extra: Record<string, unknown> = {}) {
  const base = r7Store({ events: [event(1, "goal.received", { objective: "g", tenant_id: "default" })], cursor: 0 });
  const ports = resolveUpstreamPorts({
    store: { EventStoreFactory: { create: () => base } },
    domain: c5DomainDouble(),
    reasoning,
    execution: {},
    review: {},
  });
  const wired = wireLiveHost({
    domain: ports.domain,
    executorFactories: fakeExecutorFactoryEntries(),
    executor: { implementation: "fake", config: {} },
    runtime,
    faults: { hit() {}, async pause() {} },
    holder: "host-r24",
    storeKind: "fake",
    storeConfig: { tenant_id: "default" },
    knownSecrets: [],
    timeScale: 1,
    ...extra,
  } as never);
  return { wired, base };
}

it("R24-06a pi runtime config carries every frozen C5 field with a usable GoalView and monotonic clock", async () => {
  const capture: Record<string, unknown> = {};
  const { wired } = wireStrictC5(strictC5(capture), { kind: "pi", config: { llm_provider: "anthropic", llm_model: "claude-x" } });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  const rc = capture["runtimeConfig"] as { kind: string; config: Record<string, unknown> };
  expect(rc.kind).toBe("pi");
  expect(rc.config["breakers"], "the shared breaker registry is wired").toBeDefined();
  const clock = rc.config["clock"] as { now: () => number };
  expect(typeof clock.now).toBe("function");
  expect(typeof clock.now()).toBe("number");
  expect(rc.config["provider"]).toBeDefined();
  expect(rc.config["promptStore"]).toBeDefined();
  const goalView = rc.config["goalView"] as { getGoal: (id: string) => Promise<unknown> };
  await expect(goalView.getGoal(GOAL), "the wired GoalView is usable").resolves.toBeNull();
  expect((capture["providerConfig"] as { config: Record<string, unknown> }).config["model"]).toBe("claude-x");
  await wired.host.shutdown();
}, 8_000);

it("R24-06b scripted runtime config carries turnIndex and a mandatory usable trusted_lock", async () => {
  const capture: Record<string, unknown> = {};
  const { wired } = wireStrictC5(strictC5(capture), { kind: "scripted", config: { script_path: "script.json" } });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  const rc = capture["runtimeConfig"] as { kind: string; config: Record<string, unknown> };
  expect(rc.kind).toBe("scripted");
  expect(rc.config["turnIndex"]).toBeDefined();
  expect(rc.config["breakers"]).toBeDefined();
  const trustedLock = rc.config["trusted_lock"] as { read: () => Promise<unknown> };
  await expect(trustedLock.read(), "the wired trusted_lock is usable").resolves.toBeNull();
  await wired.host.shutdown();
}, 8_000);

it("R24-06c missing breaker registry or trusted-lock reader refuses startup cleanly", async () => {
  const noBreakers = wireStrictC5(strictC5({}, ["createBreakerRegistry"]), { kind: "pi", config: {} });
  expect(noBreakers.wired.ok).toBe(false);
  if (!noBreakers.wired.ok) expect(noBreakers.wired.detail).toContain("createBreakerRegistry");
  const noLock = wireStrictC5(strictC5({}, ["createFileTrustedLockReader"]), { kind: "scripted", config: {} });
  expect(noLock.wired.ok).toBe(false);
  if (!noLock.wired.ok) expect(noLock.wired.detail).toContain("createFileTrustedLockReader");
}, 8_000);

it("R24-06d the test-only base_url reaches the provider under NODE_ENV=test and never otherwise", async () => {
  const baseUrl = ["http:", "", "127.0.0.1:9999"].join("/");
  const capture: Record<string, unknown> = {};
  // R25-05: the test-env decision is injected by the composition root (main.ts reads NODE_ENV);
  // wireLiveHost forwards the recording base_url only when allowTestLlmBaseUrl is true.
  const { wired } = wireStrictC5(strictC5(capture), { kind: "pi", config: { llm_provider: "anthropic", llm_model: "m", test_llm_base_url: baseUrl } }, { allowTestLlmBaseUrl: true });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  expect((capture["providerConfig"] as { config: Record<string, unknown> }).config["base_url"], "test env forwards the recording base_url").toBe(baseUrl);
  await wired.host.shutdown();
  // Without a configured base_url none is forwarded.
  const noUrl: Record<string, unknown> = {};
  const plain = wireStrictC5(strictC5(noUrl), { kind: "pi", config: { llm_provider: "anthropic", llm_model: "m" } });
  expect(plain.wired.ok).toBe(true);
  if (plain.wired.ok) {
    await plain.wired.started;
    expect((noUrl["providerConfig"] as { config: Record<string, unknown> }).config["base_url"]).toBeUndefined();
    await plain.wired.host.shutdown();
  }
  // Outside NODE_ENV=test a configured base_url is never forwarded. A ready registry bypasses the
  // test-only fake executor kinds so the production runtime wiring still runs.
  const registry = {
    create: () => ({
      port: {
        kind: "start_worker", hard_deadline_ms: 1_000,
        async execute() { return { kind: "complete", drafts: [] }; },
        async recover() { return { kind: "complete", drafts: [] }; },
        async cleanup() { return { confirmed_gone: true }; },
      },
    }),
  };
  const prev = process.env["NODE_ENV"];
  process.env["NODE_ENV"] = "production";
  try {
    const prodCapture: Record<string, unknown> = {};
    const prod = wireStrictC5(strictC5(prodCapture), { kind: "pi", config: { llm_provider: "anthropic", llm_model: "m", test_llm_base_url: baseUrl } }, { registry, allowTestLlmBaseUrl: false });
    expect(prod.wired.ok, prod.wired.ok ? "" : prod.wired.detail).toBe(true);
    if (prod.wired.ok) {
      await prod.wired.started;
      expect((prodCapture["providerConfig"] as { config: Record<string, unknown> }).config["base_url"], "production never forwards base_url").toBeUndefined();
      await prod.wired.host.shutdown();
    }
  } finally {
    if (prev === undefined) delete process.env["NODE_ENV"];
    else process.env["NODE_ENV"] = prev;
  }
}, 8_000);
