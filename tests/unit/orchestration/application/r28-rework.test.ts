// R28 rework: reserved stop-lane late-verification capacity with C2's 5s port budget and a
// claim-generation freshness guard, AbortSignal forwarded into assertCommandLive with bounded
// stop-lane recovery after hung pulls, no whole-operation 5s abort on multi-member resumeKill and
// a shutdown drain of the actual write settlement, and fail-closed multi-key closing-window
// protection (audits 653aceb: A1 #1-#3 + Imp #1, A2 #1-#5).
import { formalAllowedTools, formalDetectRunaway, flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { afterEach, expect, it, vi } from "vitest";
import { buildLiveHostPorts } from "../../../../src/orchestration/application/live-host-ports.js";
import { createOrchestrationHost, wireLiveHost } from "../../../../src/orchestration/application/host.js";
import { GOAL, GOAL_B, GOAL_C, KILL, OUTBOX, OUTBOX_B, TASK } from "./r7-ids.js";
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

/** A real host over the live ports at a chosen timeScale; a claimed stop_worker executes and settles. */
function stopLaneHost(store: unknown, timeScale = 0.05) {
  const registry = wireTestRegistry();
  const hooks = { wake: () => {}, unsubs: [] as Array<() => void> };
  const ports = buildLiveHostPorts(
    {
      store,
      executors: { get: (kind: string) => registry.create(kind).port },
      faults: { hit() {}, async pause() {} },
      machine: {
        rehydrate() { return {}; },
        step(_s, _e) { return { state: {}, effects: [] }; },
        projection() { return { state: "working", needs_turn: false }; },
        emergencyStop() { return []; },
      },
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p28", system: "s", user: "u" }; } },
      holder: "host-r28",
      timeScale,
      maxWorkers: 2,
    } as never,
    hooks,
  );
  const host = createOrchestrationHost(ports);
  hooks.wake = () => host.doorbell();
  return { host, ports };
}

function livePorts(store: unknown, extra: Record<string, unknown> = {}) {
  return buildLiveHostPorts(
    {
      store,
      executors: wireTestRegistry(),
      faults: { hit() {}, async pause() {} },
      machine: { rehydrate() { return {}; }, step(_s, _e) { return { state: {}, effects: [] }; }, projection() { return { state: "working", needs_turn: false }; }, emergencyStop() { return []; } },
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p28", system: "s", user: "u" }; } },
      holder: "host-r28",
      timeScale: 0.2,
      maxWorkers: 2,
      ...extra,
    } as never,
    { wake: () => undefined, unsubs: [] },
  );
}

// ---- R28-01: reserved stop-lane verification capacity, C2's 5s budget, generation freshness ----

// R28-01a (A1 #1 / A2 #1): four normal late receipts occupy every shared verification read slot
// with fence reads that never settle; the stop receipt arrives afterwards and its C2 fence answers
// `live: true` only after 600 ms — past the old 500 ms local retry cap, inside C2's 5 s port budget.
// The executor self-check is inert (the test registry has no working onWake), so only the reserved
// stop lane can drive the execution: the stop_worker must still execute while the normal
// verification capacity stays fully occupied (C4-DSP-01, C4-KILL-01/02, C2-CMD-01/07).
it("R28-01a a slow-but-live stop verification inside C2's 5s budget executes on a reserved lane while normal fence reads saturate the shared cap", async () => {
  let stopCall = 0;
  let normalCall = 0;
  let resolveHungStop!: (rows: unknown[]) => void;
  let resolveHungNormal!: (rows: unknown[]) => void;
  const hungStop = new Promise<unknown[]>((resolve) => { resolveHungStop = resolve; });
  const hungNormal = new Promise<unknown[]>((resolve) => { resolveHungNormal = resolve; });
  const completed: string[] = [];
  let normalFenceReads = 0;
  let stopFenceReads = 0;
  const normalOutboxes = ["o_01ARZ3NDEKTSV4RRFFQ69G5FAV", "o_01ARZ3NDEKTSV4RRFFQ69G5FBV", "o_01ARZ3NDEKTSV4RRFFQ69G5FCV", "o_01ARZ3NDEKTSV4RRFFQ69G5FDV"];
  const base = r7Store({ events: [RECEIVED()], cursor: 1, goal: { state: "working" } });
  const store = {
    ...base,
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] === "stop_worker") {
        stopCall += 1;
        return stopCall === 1 ? hungStop : Promise.resolve([]);
      }
      if (input.kinds[0] === "start_worker") {
        normalCall += 1;
        return normalCall === 1 ? hungNormal : Promise.resolve([]);
      }
      return Promise.resolve([]);
    },
    assertCommandLive(outboxId: string, token: string) {
      if (outboxId === OUTBOX && token === "tok-stop") {
        stopFenceReads += 1;
        // C2 answers live:true after 600ms — inside its 5s port budget (1s at timeScale 0.2).
        return sleep(600).then(() => ({ live: true, kill_requested: false, goal_terminal: false, stop_requested: false }));
      }
      normalFenceReads += 1;
      return new Promise<never>(() => undefined);
    },
    async completeCommand(outboxId: string, token: string, drafts: readonly unknown[]) {
      completed.push(token);
      return base.completeCommand(outboxId, token, drafts);
    },
  } as unknown as R7Store;
  const { host, ports } = stopLaneHost(store, 0.2);
  host.doorbell();
  // The normal pulls time out at 1s (timeScale 0.2); their late receipts then occupy every
  // verification read slot with reads that never settle.
  await sleep(1_100);
  resolveHungNormal(normalOutboxes.map((outbox, index) => ({
    goal_id: GOAL, goalId: GOAL, kind: "start_worker", attempts: 1, outbox_id: outbox, claim_token: `tok-n${index}`, task_id: TASK,
  })));
  // The drain admits a read when a task settles, so the four reads stagger by the 100ms local
  // verify budget; after it they are all outstanding and never settle.
  await sleep(300);
  expect(normalFenceReads, "the normal late receipts hold the whole shared read cap").toBe(4);
  // The stop pull timed out long ago (50ms); its late receipt arrives only now.
  resolveHungStop([stopRow(OUTBOX, "tok-stop")]);
  await sleep(850);
  await flushTicks(20);
  expect(stopFenceReads, "the stop receipt is verified on its own reserved capacity").toBeGreaterThan(0);
  expect(completed, "the slow-but-live stop_worker executes while normal verification stays saturated").toEqual(["tok-stop"]);
  expect(normalFenceReads, "the normal fence reads are still the same four unsettled reads").toBe(4);
  expect(ports.runningCount("stop")).toBe(0);
  host.closeClaims();
  await flushTicks(8);
}, 8_000);

// R28-01b (A2 #1): C2 read the OLD token while it was still live; the receipt arrives after a
// newer claim (attempts + 1) for the same outbox was already queued. The delayed old verification
// must never evict the newer receipt: the newer token executes, the old one is dropped
// (C2-CMD-01/07, C4-DSP-01/04, C4-KILL-02).
it("R28-01b a delayed older-token verification never evicts the newer queued token of the same outbox", async () => {
  let stopCall = 0;
  let resolveHung!: (rows: unknown[]) => void;
  const hung = new Promise<unknown[]>((resolve) => { resolveHung = resolve; });
  const completed: string[] = [];
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopCall += 1;
      if (stopCall === 1) return hung;
      if (stopCall === 2) return Promise.resolve([stopRow(OUTBOX, "tok-new", { attempts: 2 })]);
      return Promise.resolve([]);
    },
    assertCommandLive(_outboxId: string, token: string) {
      // The fence read of the old token started while C2 still honoured it; it answers after the
      // newer claim was already queued, inside the local verify budget.
      return sleep(80).then(() => ({
        live: token === "tok-old",
        kill_requested: false,
        goal_terminal: false,
        stop_requested: false,
      }));
    },
    completeCommand(_o: string, token: string) {
      completed.push(token);
      return Promise.resolve({ ok: true });
    },
  };
  const ports = livePorts(store);
  expect(ports.claim("stop")).toBeUndefined();
  await sleep(60);
  resolveHung([stopRow(OUTBOX, "tok-old")]);
  // The freed lane claims the re-issued command under a newer generation while the old
  // verification is still in flight.
  expect(ports.claim("stop")).toBeUndefined();
  await flushTicks(8);
  await sleep(350);
  await flushTicks(8);
  const cmd = ports.claim("stop");
  expect(cmd?.claim_token, "the newer queued token survives the delayed older verification").toBe("tok-new");
  await ports.completeCommand(OUTBOX, cmd!.claim_token!, []);
  ports.releaseClaim(cmd!);
  expect(ports.claim("stop"), "the superseded old token is dropped, never downgraded into the lane").toBeUndefined();
  expect(completed).toEqual(["tok-new"]);
  expect(ports.runningCount("stop")).toBe(0);
}, 8_000);

// ---- R28-02: AbortSignal into assertCommandLive, bounded stop-lane recovery after hung pulls ----

// R28-02a (A2 #2): the late-verification fence read receives a genuine AbortSignal at the port
// boundary, and a read that misses its verify budget is cancelled through it so C2 can recycle the
// timed-out verification (C2 store-port.md:3, C4-DSP-01).
it("R28-02a assertCommandLive receives a native AbortSignal that is aborted when the verification misses its budget", async () => {
  let stopCall = 0;
  let resolveHung!: (rows: unknown[]) => void;
  const hung = new Promise<unknown[]>((resolve) => { resolveHung = resolve; });
  const fenceSignals: unknown[] = [];
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopCall += 1;
      return stopCall === 1 ? hung : Promise.resolve([]);
    },
    assertCommandLive(_outboxId: string, _token: string, opts?: { signal?: unknown }) {
      fenceSignals.push(opts?.signal);
      // Answers after the 250ms stop verify budget (5s at timeScale 0.05) has passed.
      return sleep(400).then(() => ({ live: true, kill_requested: false, goal_terminal: false, stop_requested: false }));
    },
    completeCommand: () => Promise.resolve({ ok: true }),
  };
  const ports = livePorts(store, { timeScale: 0.05 });
  expect(ports.claim("stop")).toBeUndefined();
  await sleep(40);
  resolveHung([stopRow(OUTBOX, "tok-sig")]);
  await flushTicks(8);
  expect(fenceSignals, "the fence read is issued").toHaveLength(1);
  expect(fenceSignals[0], "C2 receives a genuine AbortSignal, never a duck-typed stand-in").toBeInstanceOf(AbortSignal);
  expect((fenceSignals[0] as AbortSignal).aborted).toBe(false);
  await sleep(300);
  expect((fenceSignals[0] as AbortSignal).aborted, "the timed-out verification is cancelled through the forwarded signal").toBe(true);
  ports.stopClaiming();
  await flushTicks(8);
}, 8_000);

// R28-02b (A2 #2): four stop pulls whose connections never settle (they ignore the abort) wedge the
// lane at the hard cap. After the backend recovers, the next poll must resume claiming and execute
// the stop — never a permanent silent wedge at zero pulls (C4-DSP-01, C4-KILL-01/02).
it("R28-02b four hung never-settling stop pulls recover boundedly once the backend answers again", async () => {
  let pulls = 0;
  const completed: string[] = [];
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      pulls += 1;
      if (pulls <= 4) return new Promise<unknown[]>(() => undefined);
      if (pulls === 5) return Promise.resolve([stopRow(OUTBOX, "tok-recover")]);
      return Promise.resolve([]);
    },
    completeCommand(_o: string, token: string) {
      completed.push(token);
      return Promise.resolve({ ok: true });
    },
  };
  const { host, ports } = stopLaneHost(store, 0.05);
  host.doorbell();
  for (let poll = 0; poll < 30 && pulls < 4; poll += 1) {
    await sleep(10);
    host.doorbell();
  }
  expect(pulls, "the lane pulls up to the hard cap").toBe(4);
  for (let poll = 0; poll < 10; poll += 1) {
    await sleep(10);
    host.doorbell();
  }
  expect(pulls, "the wedged lane issues no further pull while the connections stay unsettled").toBe(4);
  expect(completed).toEqual([]);
  // The backend recovers; the aborted connections have crossed the wall-clock recovery boundary.
  await sleep(2_100);
  host.doorbell();
  await sleep(80);
  await flushTicks(20);
  expect(pulls, "a bounded recovery probe asks the recovered backend").toBeGreaterThanOrEqual(5);
  expect(completed, "the next poll resumes claiming and the stop executes").toEqual(["tok-recover"]);
  expect(ports.runningCount("stop")).toBe(0);
  host.closeClaims();
  await flushTicks(8);
}, 8_000);

// R28-02c (A2 #2) / R34-01: a store that refuses recovery is reported unrecoverable once the
// two reserved recovery claim slots are hung past their budgets. Ordinary cap 4 plus those
// two slots is the combined ceiling of 6 — a seventh unsettled claim is not issued.
it("R28-02c a stop lane whose recovery probes keep failing is explicitly reported unrecoverable", async () => {
  let pulls = 0;
  const lines: string[] = [];
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      pulls += 1;
      return new Promise<unknown[]>(() => undefined);
    },
    completeCommand: () => Promise.resolve({ ok: true }),
  };
  const ports = livePorts(store, { timeScale: 0.05, onExecutorError: (line: string) => lines.push(line) });
  for (let poll = 0; poll < 42; poll += 1) {
    await sleep(10);
    expect(ports.claim("stop")).toBeUndefined();
  }
  expect(pulls).toBe(4);
  for (let round = 0; round < 3; round += 1) {
    await sleep(2_100);
    expect(ports.claim("stop")).toBeUndefined();
    await sleep(30);
  }
  expect(pulls, "ordinary cap plus two hung recovery claims stays within the combined ceiling").toBe(6);
  const degraded = lines.filter((line) => line.startsWith("stop_lane.unrecoverable"));
  expect(degraded, "the unrecoverable stop lane is reported exactly once").toHaveLength(1);
  expect(degraded[0]).toContain("probe_failures: 2");
  ports.stopClaiming();
  await flushTicks(8);
}, 12_000);

// ---- R28-03: no whole-operation 5s abort on multi-member resumeKill; shutdown drains the write ----

const TICK_DB_NOW_MS = Date.parse("2026-11-28T12:00:00.000Z");
const KILL_MEMBERS = [GOAL, GOAL_B, GOAL_C];

function liveDomain(store: unknown, projectionState = "working") {
  return {
    EventStoreFactory: { create: () => store },
    Goal: { rehydrate() { return {}; } },
    step(state: unknown) { return { state, effects: [] }; },
    projection() { return { state: projectionState, needs_turn: false, tasks: [] }; },
    detectRunaway: formalDetectRunaway,
    allowedTools: formalAllowedTools,
    emergencyStop() { return []; },
    Policy: { check() { return { allow: true }; } },
    AgentRuntime: { async runTurn() { return {}; } },
    ContextBuilder: { build() { return { prompt_version: "p28", system: "s", user: "u" }; } },
  };
}

// R28-03a (A1 #2 / A2 #4): C2's 5s budget is PER Goal transaction. A multi-member resumeKill whose
// members EACH stay inside that budget must commit even when the whole sweep cumulatively exceeds
// 5s — the host's local 1s wait is pacing, never a whole-operation cancel timer (C4-KILL-04,
// C2-KILL-02 G3/G4, c2 design §4).
it("R28-03a a multi-member resumeKill commits when each member stays inside C2's per-Goal 5s budget but the sweep cumulatively exceeds 5s", async () => {
  const strictErrors: string[] = [];
  const signals: AbortSignal[] = [];
  const committed: string[] = [];
  const progressed: string[] = [];
  const steps: string[] = [];
  const base = r7Store({
    incompleteKills: [{ kill_id: KILL, registered_at: "2026-11-28T11:59:58.000Z", pending_goal_ids: KILL_MEMBERS }],
  });
  const store = {
    ...base,
    async resumeKill(killId: string, opts?: { signal?: unknown }) {
      const given = opts?.signal;
      if (!(given instanceof AbortSignal)) {
        strictErrors.push(Object.prototype.toString.call(given));
        throw Object.assign(new TypeError('The "signal" argument must be an instance of AbortSignal'), { code: "ERR_INVALID_ARG_TYPE" });
      }
      signals.push(given);
      for (const member of KILL_MEMBERS) {
        // C2 enforces its 5s budget PER Goal transaction: each member composes a fresh one.
        const composed = AbortSignal.any([given, AbortSignal.timeout(5_000)]);
        await sleep(1_800);
        steps.push(composed.aborted ? "aborted" : "live");
        if (composed.aborted) throw Object.assign(new Error("aborted"), { code: "Aborted" });
        progressed.push(member);
      }
      committed.push(killId);
      return { goal_ids: KILL_MEMBERS };
    },
  } as unknown as R7Store;
  const errorLines: string[] = [];
  const wired = wireLiveHost({
    domain: liveDomain(store),
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
    storeKind: "fake",
    storeConfig: {},
    onExecutorError: (line: string) => errorLines.push(line),
  } as never);
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.tick(TICK_DB_NOW_MS);
  // 3 members x 1.8s = 5.4s cumulative — past the old whole-operation 5s cancel timer.
  await sleep(5_700);
  expect(strictErrors, "C2's native AbortSignal.any accepts the host's signal").toEqual([]);
  expect(signals, "exactly one resumeKill write was issued").toHaveLength(1);
  expect(steps, "no member is cancelled by a whole-operation timer").toEqual(["live", "live", "live"]);
  expect(progressed, "every member's transaction ran to its commit").toEqual(KILL_MEMBERS);
  expect(committed, "the cumulative >5s multi-member resume commits").toEqual([KILL]);
  expect(errorLines.filter((line) => line.startsWith("kill.resume_failed")), "a committed resume is not a failure").toEqual([]);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
}, 15_000);

// R28-03b (A1 Imp #1 / A2 #5): the first shutdown signal arrives AFTER the 1s local wait resolved
// (`unsettled`) while the underlying resumeKill transaction is still committing. The drain must
// track the ACTUAL write: store.dispose() waits until it settles (C4-SHUT-01/01a).
it("R28-03b shutdown after the local wait resolved waits for the in-flight resumeKill write before store.dispose", async () => {
  let committedAt: number | undefined;
  let disposedAt: number | undefined;
  let disposeSawCommit = false;
  const base = r7Store({
    incompleteKills: [{ kill_id: KILL, registered_at: "2026-11-28T11:59:58.000Z", pending_goal_ids: [GOAL] }],
  });
  const store = {
    ...base,
    async resumeKill(_killId: string) {
      await sleep(1_600);
      committedAt = Date.now();
      return { goal_ids: [GOAL] };
    },
    async dispose() {
      disposedAt = Date.now();
      disposeSawCommit = committedAt !== undefined;
    },
  } as unknown as R7Store;
  const wired = wireLiveHost({
    domain: liveDomain(store),
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
    storeKind: "fake",
    storeConfig: {},
  } as never);
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.tick(TICK_DB_NOW_MS);
  // The 1s local wait has resolved; the 1.6s write is still committing.
  await sleep(1_200);
  expect(committedAt, "the underlying write is still in flight when the first signal arrives").toBeUndefined();
  const outcome = await wired.host.shutdown();
  expect(outcome).toMatchObject({ exitCode: 0 });
  expect(disposeSawCommit, "store.dispose() waits until the resumeKill write settles").toBe(true);
  expect(disposedAt!, "the store is disposed only after the commit").toBeGreaterThanOrEqual(committedAt!);
}, 8_000);

// ---- R28-04: fail-closed multi-key closing window (no atomic C2 fence yet) ----

/** A real host whose stop executor registers one review copy on the Goal scope (once per host). */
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
        step(_s, _e) { return { state: {}, effects: [] }; },
        projection() { return { state: "stopped", needs_turn: false }; },
        emergencyStop() { return []; },
      },
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p28", system: "s", user: "u" }; } },
      holder: "host-r28",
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

// R28-04a (A1 #3 / A2 #3): the Goal has two stop keys. A rearm of A lands AFTER A's closing read
// resolved `done` and BEFORE B's closing read finishes — the exact window the R27-05 concurrent
// closing pass still leaves open, because the staggered reads are not one consistent snapshot.
// Without a C2 atomic multi-key fence the scope must be retained (0 disposals, scratch preserved),
// even after the rearmed command completes (C4-DSP-08/09, C2-CMD-08a, Q-C4-C2-REARM-DISPOSE-FENCE).
it("R28-04a a rearm of key A inside the closing window holds the multi-key scope fail-closed, with no atomic fence", async () => {
  const timeline: string[] = [];
  const completed: string[] = [];
  const persisted: Record<string, { state: string; rearm_count: number }> = {
    [OUTBOX]: { state: "done", rearm_count: 0 },
    [OUTBOX_B]: { state: "done", rearm_count: 0 },
  };
  let aReads = 0;
  let bReads = 0;
  let aReadsWhenBHeld: number | undefined;
  let releaseB: (() => void) | undefined;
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
        aReads += 1;
        return { ...persisted[OUTBOX] };
      }
      bReads += 1;
      if (bReads === 4) {
        // A's closing read of the concurrent pass already answered; B's is held here.
        aReadsWhenBHeld = aReads;
        await new Promise<void>((resolve) => { releaseB = resolve; });
      }
      return { ...persisted[OUTBOX_B] };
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
  const host = scopeHost(store, timeline);
  host.doorbell();
  for (let poll = 0; poll < 80 && releaseB === undefined && timeline.length === 0; poll += 1) await flushTicks(2);
  expect(completed).toEqual(["tok1", "tokK"]);
  if (releaseB !== undefined) {
    // A staggered closing pass exists: A's closing read resolved before B's — the audited window.
    expect(aReadsWhenBHeld, "A's closing read resolved before B's was held").toBeGreaterThanOrEqual(4);
    persisted[OUTBOX] = { state: "pending", rearm_count: 1 };
    releaseB();
  } else {
    // Fail-closed retention decided before any staggered closing read; inject the rearm anyway.
    persisted[OUTBOX] = { state: "pending", rearm_count: 1 };
  }
  await flushTicks(60);
  expect(timeline, "a rearm inside the closing window must not dispose the multi-key scope").toEqual([]);
  // The rearmed command is re-claimed and completes; without the atomic fence the scope stays held.
  reQueue.push([stopClaim(OUTBOX, "tok2", { attempts: 2, rearm_count: 1 })]);
  host.doorbell();
  await flushTicks(60);
  expect(completed).toEqual(["tok1", "tokK", "tok2"]);
  expect(timeline, "without the C2 atomic fence the multi-key scope is retained, never disposed on staggered reads").toEqual([]);
  host.closeClaims();
  await flushTicks(8);
}, 8_000);

// R28-04b / R29-03: a single-key stop scope has the SAME irreducible post-read-rearm window as a
// multi-key scope — another host can rearm after this host's last read and before `scope.dispose()`.
// No local read sequence closes it, and the unsanctioned readCommandSnapshot port is not consulted.
// Both single-key and multi-key terminal stop scopes are retained fail-closed pending the atomic
// C2 fence (Q-C4-C2-REARM-DISPOSE-FENCE, C4-DSP-08/09).
it("R28-04b single-key and multi-key terminal stop scopes are retained fail-closed without an atomic CAS fence", async () => {
  // (1) Single key: every persisted read is terminal, yet the scope is retained.
  {
    const timeline: string[] = [];
    const base = r7Store({
      events: [RECEIVED()], cursor: 1, goal: { state: "stopped" }, claims: [[stopClaim(OUTBOX, "tok1")]],
    });
    const store = { ...base, getCommand: () => ({ state: "done", rearm_count: 0 }) } as unknown as R7Store;
    const host = scopeHost(store, timeline);
    host.doorbell();
    await flushTicks(40);
    expect(timeline, "a single-key terminal stop scope is retained fail-closed").toEqual([]);
    host.closeClaims();
    await flushTicks(8);
  }
  // (2) Multi-key: every persisted read is terminal, yet the scope is retained.
  {
    const timeline: string[] = [];
    const base = r7Store({
      events: [RECEIVED()], cursor: 1, goal: { state: "stopped" },
      claims: [[stopClaim(OUTBOX, "tok1"), stopClaim(OUTBOX_B, "tokK")]],
    });
    const store = { ...base, getCommand: () => ({ state: "done", rearm_count: 0 }) } as unknown as R7Store;
    const host = scopeHost(store, timeline);
    host.doorbell();
    await flushTicks(40);
    expect(timeline, "a multi-key terminal stop scope is retained fail-closed").toEqual([]);
    host.closeClaims();
    await flushTicks(8);
  }
}, 8_000);
