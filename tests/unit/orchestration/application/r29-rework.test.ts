// R29 rework: per-request recovery-probe accounting and late-probe token verification (R29-01),
// stop-lane verification-capacity reclaim on backend recovery (R29-02), removal of the unsanctioned
// readCommandSnapshot disposal branch (R29-03), unified all-write shutdown settlement and bounded
// non-stacking per-kill_id resumeKill (R29-04) — audits b799d45: A1 #1-#3 + Imp #1, A2 #1-#5.
import { afterEach, expect, it, vi } from "vitest";
import { buildLiveHostPorts } from "../../../../src/orchestration/application/live-host-ports.js";
import { createOrchestrationHost } from "../../../../src/orchestration/application/host.js";
import { boundedResumeKill } from "../../../../src/orchestration/application/scheduler.js";
import { flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { GOAL, KILL, OUTBOX, OUTBOX_B, TASK } from "./r7-ids.js";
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

const stopRow = (outbox: string, token: string, extra: Record<string, unknown> = {}) => ({
  goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: outbox, claim_token: token, task_id: TASK, ...extra,
});

const stopClaim = (outbox: string, token: string, extra: Record<string, unknown> = {}) => ({
  goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: outbox, claim_token: token, task_id: TASK, ...extra,
});

/** A real host over the live ports; its doorbell wake loop drives repeated stop pulls to the cap. */
function stopLaneHost(store: unknown, timeScale = 0.05, extra: Record<string, unknown> = {}) {
  const registry = wireTestRegistry();
  const hooks = { wake: () => {}, unsubs: [] as Array<() => void> };
  const ports = buildLiveHostPorts(
    {
      store,
      executors: { get: (kind: string) => registry.create(kind).port },
      faults: { hit() {}, async pause() {} },
      machine: {
        rehydrate() { return {}; },
        step(_s: unknown, _e: unknown) { return { state: {}, effects: [] }; },
        projection() { return { state: "working", needs_turn: false }; },
        emergencyStop() { return []; },
      },
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p29", system: "s", user: "u" }; } },
      holder: "host-r29",
      timeScale,
      maxWorkers: 2,
      ...extra,
    } as never,
    hooks,
  );
  const host = createOrchestrationHost(ports);
  hooks.wake = () => host.doorbell();
  return { host, ports };
}

const wedgeStopLane = (): Promise<void> => new Promise(() => undefined);

// ---- R29-01: per-request recovery-probe accounting + late-probe token/generation verification ----

// R29-01a (A1 #1 / A2 #2): a recovery probe whose LOCAL budget timed out settles LATE with a
// non-empty row. That late receipt must take the SAME path as every late pull receipt — C2's
// assertCommandLive fence plus the generation guard — never a direct acceptClaims that enqueues a
// token C2 no longer honours (C2-CMD-01/07, C4-DSP-04, C4-KILL-02).
it("R29-01a a late non-empty recovery-probe receipt is fence-verified and dropped when C2 says it is stale", async () => {
  let pulls = 0;
  const completed: string[] = [];
  let fenceReads = 0;
  let resolveLateProbe!: (rows: unknown[]) => void;
  const lateProbe = new Promise<unknown[]>((resolve) => { resolveLateProbe = resolve; });
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      pulls += 1;
      if (pulls <= 4) return wedgeStopLane();
      if (pulls === 5) return lateProbe; // probe A: local budget aborts, settles late + non-empty
      return Promise.resolve([]);
    },
    assertCommandLive(_outboxId: string, token: string) {
      fenceReads += 1;
      // The probe's row is OLD: by the time it settles C2 has moved the claim on and no longer
      // honours this token. A verified receipt must be dropped, never executed.
      return Promise.resolve({ live: token === "tok-live", kill_requested: false, goal_terminal: false, stop_requested: false });
    },
    completeCommand(_o: string, token: string) {
      completed.push(token);
      return Promise.resolve({ ok: true });
    },
  };
  const { host } = stopLaneHost(store);
  host.doorbell();
  for (let poll = 0; poll < 30 && pulls < 4; poll += 1) {
    await sleep(10);
    host.doorbell();
  }
  expect(pulls, "the lane is wedged at the hard cap of unsettled pulls").toBe(4);
  // Cross the first recovery boundary: probe A is issued; its local budget aborts but A stays hung.
  await sleep(2_100);
  host.doorbell();
  await sleep(60);
  expect(pulls, "the first recovery boundary issued probe A").toBe(5);
  // Probe A settles LATE, non-empty, carrying a token C2 no longer honours.
  resolveLateProbe([stopRow(OUTBOX, "tok-old")]);
  await flushTicks(20);
  await sleep(300);
  expect(fenceReads, "the late probe receipt is re-verified through assertCommandLive, not accepted directly").toBeGreaterThan(0);
  expect(completed, "a stale late probe receipt is never enqueued or executed").toEqual([]);
  host.closeClaims();
  await flushTicks(8);
}, 12_000);

// R29-01b (A1 #1 / A2 #1): probe A's budget times out and probe B is in flight. Probe A then
// settles late. Its settlement must NOT clear probe B's in-flight marker nor reset the dead
// connection bookkeeping; recovery is recognised only by the call that actually proves it, so a
// third probe is never stacked while B is outstanding (C4-DSP-01, C4-KILL-01).
it("R29-01b a late-settling timed-out probe A does not clear an in-flight probe B and does not reset dead slots", async () => {
  let pulls = 0;
  const completed: string[] = [];
  let resolveA!: (rows: unknown[]) => void;
  const probeA = new Promise<unknown[]>((resolve) => { resolveA = resolve; });
  let resolveB!: (rows: unknown[]) => void;
  const probeB = new Promise<unknown[]>((resolve) => { resolveB = resolve; });
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      pulls += 1;
      if (pulls <= 4) return wedgeStopLane();
      if (pulls === 5) return probeA;
      if (pulls === 6) return probeB;
      if (pulls === 7) return Promise.resolve([stopRow(OUTBOX, "tok-recover")]);
      return Promise.resolve([]);
    },
    assertCommandLive() {
      return Promise.resolve({ live: true, kill_requested: false, goal_terminal: false, stop_requested: false });
    },
    completeCommand(_o: string, token: string) {
      completed.push(token);
      return Promise.resolve({ ok: true });
    },
  };
  const { host } = stopLaneHost(store);
  host.doorbell();
  for (let poll = 0; poll < 30 && pulls < 4; poll += 1) {
    await sleep(10);
    host.doorbell();
  }
  expect(pulls).toBe(4);
  // Boundary 1: probe A issued and times out locally (stays hung underneath).
  await sleep(2_100);
  host.doorbell();
  await sleep(60);
  expect(pulls).toBe(5);
  // Boundary 2: probe B issued while A is still genuinely unsettled.
  await sleep(2_000);
  host.doorbell();
  await sleep(60);
  expect(pulls, "a bounded probe B starts while timed-out probe A remains unsettled").toBe(6);
  // Probe A settles late and EMPTY: it must not clear B's marker, must not reset dead slots.
  resolveA([]);
  await flushTicks(20);
  await sleep(100);
  host.doorbell();
  await sleep(60);
  expect(pulls, "A's late empty receipt starts no third probe while B is in flight").toBe(6);
  expect(completed, "no claim is recovered by A's empty late receipt").toEqual([]);
  // Probe B now settles empty too: its recovery is confirmed at the next boundary, frees the dead
  // slots and issues the recovered pull, so the stop executes.
  resolveB([]);
  await sleep(2_100);
  host.doorbell();
  await flushTicks(30);
  expect(pulls, "the next boundary after B settled issues the recovered pull").toBeGreaterThanOrEqual(7);
  await sleep(300);
  expect(completed, "the recovered stop executes").toEqual(["tok-recover"]);
  host.closeClaims();
  await flushTicks(8);
}, 20_000);

// R29-01c (A1 #1 / A2 #1): a recovery probe whose claimCommands throws SYNCHRONOUSLY still counts
// as an attempt and advances the recovery boundary — it is not re-issued on the same boundary and
// never stacks a hung call. After three sync failures the lane is reported unrecoverable once
// (C4-DSP-01, C4-KILL-01/02).
it("R29-01c a synchronously throwing recovery probe advances the boundary and stays bounded to one probe per window", async () => {
  let pulls = 0;
  const lines: string[] = [];
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      pulls += 1;
      if (pulls <= 4) return wedgeStopLane();
      throw Object.assign(new Error("connection refused"), { code: "StoreUnavailable" });
    },
    completeCommand: () => Promise.resolve({ ok: true }),
  };
  const { host } = stopLaneHost(store, 0.05, { onExecutorError: (line: string) => lines.push(line) });
  host.doorbell();
  for (let poll = 0; poll < 30 && pulls < 4; poll += 1) {
    await sleep(10);
    host.doorbell();
  }
  expect(pulls).toBe(4);
  for (let window = 0; window < 3; window += 1) {
    await sleep(2_100);
    host.doorbell();
    await sleep(30);
    expect(pulls, `window ${window + 1} issues exactly one probe`).toBe(5 + window);
    for (let hammer = 0; hammer < 5; hammer += 1) host.doorbell();
    expect(pulls, "a synchronous throw never stacks a probe within one boundary").toBe(5 + window);
  }
  const degraded = lines.filter((line) => line.startsWith("stop_lane.unrecoverable"));
  expect(degraded, "three sync probe failures report the lane unrecoverable exactly once").toHaveLength(1);
  host.closeClaims();
  await flushTicks(8);
}, 12_000);

// ---- R29-02: stop-lane verification capacity is reclaimed on backend recovery ----

// R29-02 / R31-01 / R32-01 (A1 #2 / A2 #3): four stop assertCommandLive verifications ignore their
// abort and never settle, holding the normal verification cap. A claimCommands probe that answers
// [] recovers the PULL lane only. It must not refund those unsettled verification slots. R32 may
// add paced recovery fences up to 6 total; while they also hang the queued stop does not run, and
// the host may stop instead of claiming until the lease expires (C4-DSP-01/04/07, C4-KILL-02).
it("R29-02 a claimCommands recovery probe does not refund hung assertCommandLive slots", async () => {
  let stopPulls = 0;
  let fenceReads = 0;
  const completed: string[] = [];
  let resolveFirst!: (rows: unknown[]) => void;
  const firstPull = new Promise<unknown[]>((resolve) => { resolveFirst = resolve; });
  let resolveValid!: (rows: unknown[]) => void;
  const validPull = new Promise<unknown[]>((resolve) => { resolveValid = resolve; });
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopPulls += 1;
      if (stopPulls === 1) return firstPull;
      if (stopPulls === 6) return Promise.resolve([]); // pull-lane recovery: the backend answers
      if (stopPulls === 7) return validPull;
      return new Promise<never>(() => undefined);
    },
    assertCommandLive() {
      fenceReads += 1;
      return new Promise<never>(() => undefined);
    },
    completeCommand(_o: string, token: string) {
      completed.push(token);
      return Promise.resolve({ ok: true });
    },
  };
  const { host } = stopLaneHost(store);
  host.doorbell();
  await sleep(40);
  resolveFirst([
    stopRow(OUTBOX, "tok-stale1"),
    stopRow(OUTBOX, "tok-stale2"),
    stopRow(OUTBOX, "tok-stale3"),
    stopRow(OUTBOX, "tok-stale4"),
  ]);
  await flushTicks(30);
  await sleep(400);
  expect(stopPulls, "the lane wedged at the pull hard cap after the stale receipts").toBeGreaterThanOrEqual(5);
  const readsAtCap = fenceReads;
  // The recovery probe waits a full unscaled window after the LATEST abort. A verify or pull abort
  // can land during a single sleep, so keep doorbelling until that window has actually opened.
  // R32-01: hung recovery fences stop the host once the unsettled total hits 6, so the pull lane
  // may not reach a later claim. The refund invariant is the fence count, not that later pull.
  const probeDeadline = Date.now() + 6_000;
  while (stopPulls < 7 && fenceReads <= readsAtCap && Date.now() < probeDeadline) {
    await sleep(200);
    host.doorbell();
    await flushTicks(4);
  }
  if (stopPulls >= 7) {
    resolveValid([stopRow(OUTBOX, "tok-valid")]);
    await flushTicks(8);
  }
  expect(fenceReads, "the claim probe does not refund unsettled verification reads").toBeGreaterThanOrEqual(readsAtCap);
  expect(fenceReads, "verification reads stay within 4 normal slots plus 2 recovery probes").toBeLessThanOrEqual(6);
  expect(completed, "the queued valid stop does not run on refunded verification slots").toEqual([]);
  host.closeClaims();
  await flushTicks(8);
}, 20_000);

// ---- R29-03: remove the unsanctioned readCommandSnapshot disposal branch (fail-closed retention) ----

/** A real host whose stop/normal executor registers one review copy on the Goal scope (once per host). */
function scopeHost(store: unknown, timeline: string[]) {
  let registered = false;
  const registerOnce = (ctx: { scope: { register: (resource: unknown) => void } }) => {
    if (registered) return;
    registered = true;
    ctx.scope.register({ type: "review_scratch", id: "scratch", remove: () => timeline.push("remove:scratch") });
  };
  const registry = wireTestRegistry({
    execute(_cmd: unknown, ctx: { scope: { register: (resource: unknown) => void } }) {
      registerOnce(ctx);
      return Promise.resolve({ kind: "complete", drafts: [] });
    },
    recover(_cmd: unknown, _prior: unknown, ctx: { scope: { register: (resource: unknown) => void } }) {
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
      machine: {
        rehydrate() { return {}; },
        step(_s: unknown, _e: unknown) { return { state: {}, effects: [] }; },
        projection() { return { state: "stopped", needs_turn: false }; },
        emergencyStop() { return []; },
      },
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p29", system: "s", user: "u" }; } },
      holder: "host-r29",
      timeScale: 0.05,
      confirmGone: () => true,
    } as never,
    hooks,
  );
  const host = createOrchestrationHost(ports);
  hooks.wake = () => host.doorbell();
  return host;
}

// R29-03a (A1 #3 / A2 #4): even a SINGLE stop key has an irreducible post-read-rearm window —
// another host can rearm after this host's last read and before scope.dispose(). Until C2 publishes
// an atomic dispose-vs-rearm CAS fence (Q-C4-C2-REARM-DISPOSE-FENCE), the scope is retained
// fail-closed regardless of how terminal the reads look. The store offers the speculative
// readCommandSnapshot port; the host must never consume it for disposal.
it("R29-03a a single-key terminal stop scope is retained without an atomic CAS fence, even when readCommandSnapshot is offered", async () => {
  const timeline: string[] = [];
  const base = r7Store({
    events: [RECEIVED()], cursor: 1, goal: { state: "stopped" }, claims: [[stopClaim(OUTBOX, "tok1")]],
  });
  let snapshotReads = 0;
  const store = {
    ...base,
    getCommand: () => ({ state: "done", rearm_count: 0 }),
    readCommandSnapshot: (outboxIds: readonly string[]) => {
      snapshotReads += 1;
      return Object.fromEntries(outboxIds.map((id) => [id, { state: "done", rearm_count: 0 }]));
    },
  } as unknown as R7Store;
  const host = scopeHost(store, timeline);
  host.doorbell();
  await flushTicks(60);
  expect(snapshotReads, "the unsanctioned readCommandSnapshot port is never consulted").toBe(0);
  expect(timeline, "a post-read-rearm-uncertain single-key stop scope is retained, never disposed").toEqual([]);
  host.closeClaims();
  await flushTicks(8);
}, 8_000);

// R29-03b: a multi-key terminal stop scope is likewise retained even if the store offers a clean
// atomic-looking snapshot — that snapshot proves state only at read time, not up to dispose.
it("R29-03b a multi-key terminal stop scope is retained without an atomic CAS fence even when readCommandSnapshot returns clean", async () => {
  const timeline: string[] = [];
  const base = r7Store({
    events: [RECEIVED()], cursor: 1, goal: { state: "stopped" },
    claims: [[stopClaim(OUTBOX, "tok1"), stopClaim(OUTBOX_B, "tokK")]],
  });
  const store = {
    ...base,
    getCommand: () => ({ state: "done", rearm_count: 0 }),
    readCommandSnapshot: (outboxIds: readonly string[]) =>
      Object.fromEntries(outboxIds.map((id) => [id, { state: "done", rearm_count: 0 }])),
  } as unknown as R7Store;
  const host = scopeHost(store, timeline);
  host.doorbell();
  await flushTicks(60);
  expect(timeline, "the multi-key stop scope is retained pending the C2/Owner fence ruling").toEqual([]);
  host.closeClaims();
  await flushTicks(8);
}, 8_000);

// R29-03c: a terminal finished Goal whose command is a NORMAL worker (not a stop key) keeps its
// clean disposal path — the fail-closed retention applies only to post-read-rearm-uncertain stop
// scopes (C4-DSP-08/09).
it("R29-03c a terminal finished Goal whose worker command completed still releases its scope", async () => {
  const timeline: string[] = [];
  const normalRow = {
    goal_id: GOAL, goalId: GOAL, kind: "start_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok-w", task_id: TASK,
  };
  const base = r7Store({
    events: [RECEIVED()], cursor: 1, goal: { state: "finished" }, claims: [[normalRow]],
  });
  const store = { ...base, getCommand: () => ({ state: "done", rearm_count: 0 }) } as unknown as R7Store;
  const host = scopeHost(store, timeline);
  host.doorbell();
  await flushTicks(80);
  expect(timeline, "a completed non-stop finished Goal's scope still releases").toEqual(["remove:scratch"]);
  host.closeClaims();
  await flushTicks(8);
}, 8_000);

// ---- R29-04: unified all-write shutdown settlement + bounded non-stacking per-kill_id resumeKill ----

const TICK_DB_NOW = Date.parse("2026-11-28T12:00:00.000Z");

// R29-04a (A1 Imp #1 / A2 #5, scheduler.ts:1891): while ONE resumeKill write for a kill_id is in
// flight inside C2's per-Goal budget, repeated sweeps past the local wait and cooldown must coalesce
// onto it — never stack a second/third concurrent write for the same kill_id (C4-KILL-04, C2-KILL-02).
it("R29-04a repeated sweeps coalesce onto one in-flight resumeKill write per kill_id", async () => {
  let writes = 0;
  let resolveWrite!: (value: unknown) => void;
  const writeGate = new Promise<unknown>((resolve) => { resolveWrite = resolve; });
  let dbNow = TICK_DB_NOW;
  const store = {
    nowMs: () => dbNow,
    resumeKill() {
      writes += 1;
      return writeGate; // stays inside C2's per-Goal 5s budget across every call below
    },
  };
  const first = boundedResumeKill(store as never, KILL, dbNow);
  await flushTicks(8);
  expect(writes, "the first sweep issues one write").toBe(1);
  // Past the 1s local wait; the bounded caller returned `unsettled` but the write is still live.
  dbNow += 1_100;
  await expect(first).resolves.toEqual({ kind: "unsettled" });
  // Repeated sweeps: past the short retry cooldown, then repeatedly while the write still commits.
  for (let i = 0; i < 3; i += 1) {
    dbNow += 5_300; // beyond the C2 write-budget pacing, so the OLD code re-issued a stacked write
    const outcome = await boundedResumeKill(store as never, KILL, dbNow);
    expect(outcome.kind === "skipped" || outcome.kind === "unsettled").toBe(true);
    await flushTicks(4);
  }
  expect(writes, "no sweep stacks a concurrent write for an already in-flight kill_id").toBe(1);
  resolveWrite({ goal_ids: [GOAL] });
  await flushTicks(8);
}, 8_000);

// R29-04b (A2 #5 / A1 Imp #1, shutdown.ts + live-host-ports.ts releaseLeases): an ordinary command
// write (completeCommand) still unsettled at the release phase must hold the store — `store.dispose()`
// is never called mid-commit — and the release reports an explicit unconfirmed failure
// (C4-SHUT-01/01a).
it("R29-04b an ordinary command write unsettled at release holds the store (no premature dispose)", async () => {
  let disposed = 0;
  let resolveComplete!: (value: unknown) => void;
  const completeGate = new Promise<unknown>((resolve) => { resolveComplete = resolve; });
  const store = {
    claimCommands: () => Promise.resolve([]),
    completeCommand: () => completeGate,
    failCommand: () => Promise.resolve({ ok: true }),
    dispose: () => { disposed += 1; return Promise.resolve(); },
  };
  const { ports } = stopLaneHost(store);
  void ports.completeCommand?.(OUTBOX, "tok1", []);
  await flushTicks(4);
  await expect(ports.releaseLeases?.()).rejects.toMatchObject({ code: "LeaseLost" });
  expect(disposed, "the store is never disposed while an ordinary command write is unsettled").toBe(0);
  resolveComplete({ ok: true });
  await flushTicks(8);
}, 8_000);
