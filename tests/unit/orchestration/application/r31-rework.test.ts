// R31 rework: verification recovery must not ride claimCommands (R31-01); incomplete-kill
// probes are bounded and shutdown keeps the original resumeKill in the drain (R31-02).
import { afterEach, expect, it } from "vitest";
import { buildLiveHostPorts } from "../../../../src/orchestration/application/live-host-ports.js";
import { createOrchestrationHost, serveUntilSignal } from "../../../../src/orchestration/application/host.js";
import { boundedResumeKill, pendingResumeWrites } from "../../../../src/orchestration/application/scheduler.js";
import { flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { GOAL, KILL, OUTBOX, OUTBOX_B, OUTBOX_C, TASK } from "./r7-ids.js";

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason);
});

afterEach(async () => {
  await flushTicks(8);
  expect(unhandled, "no unhandled promise rejection").toEqual([]);
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => {
  globalThis.setTimeout(resolve, ms);
});

const stopRow = (outbox: string, token: string) => ({
  goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: outbox, claim_token: token, task_id: TASK,
});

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
      contextBuilder: { build() { return { prompt_version: "p31", system: "s", user: "u" }; } },
      holder: "host-r31",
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

// R31-01 (A1 #1, A2 Imp #1): claimCommands answering [] must not refund unsettled
// assertCommandLive slots or schedule a 0ms re-probe. While those reads hang, verification
// stays at the cap, host timers still fire, and a real SIGTERM listener still runs.
it("R31-01 hung assertCommandLive stays capped while claimCommands returns [] and SIGTERM still runs", async () => {
  let stopClaims = 0;
  let verifyIssued = 0;
  let verifyInFlight = 0;
  let maxVerify = 0;
  let spin = false;
  let releaseFirst!: (rows: unknown[]) => void;
  const firstPull = new Promise<unknown[]>((resolve) => {
    releaseFirst = resolve;
  });
  let host!: { closeClaims(): void; doorbell(): void };
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopClaims += 1;
      // A microtask re-probe crosses this long before the 2s recovery interval.
      if (stopClaims > 40) {
        spin = true;
        host.closeClaims();
        return Promise.resolve([]);
      }
      if (stopClaims === 1) return firstPull;
      return Promise.resolve([]);
    },
    assertCommandLive() {
      verifyIssued += 1;
      verifyInFlight += 1;
      maxVerify = Math.max(maxVerify, verifyInFlight);
      return new Promise(() => undefined);
    },
    completeCommand() {
      return Promise.resolve({ ok: true });
    },
  };
  const built = stopLaneHost(store, 0.05);
  host = built.host;
  let timerFired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sigtermRan = false;
  const onSigterm = (): void => {
    sigtermRan = true;
  };
  process.on("SIGTERM", onSigterm);
  try {
    host.doorbell();
    await sleep(40);
    releaseFirst([
      stopRow(OUTBOX, "tok-s1"),
      stopRow(OUTBOX_B, "tok-s2"),
      stopRow(OUTBOX_C, "tok-s3"),
      stopRow("o_01ARZ3NDEKTSV4RRFFQ69G5FDV", "tok-s4"),
      stopRow("o_01ARZ3NDEKTSV4RRFFQ69G5FEV", "tok-s5"),
    ]);
    await flushTicks(20);
    // Past the verification budget and the 2s recovery boundary. A [] probe that refunds
    // unsettled reads, or that re-arms with no delay, spins here.
    const started = Date.now();
    while (!spin && Date.now() - started < 2_600) await sleep(50);
    expect(spin, `claimCommands re-probed without a timer (${stopClaims} stop pulls, ${verifyIssued} fence reads)`).toBe(false);
    expect(maxVerify, "assertCommandLive concurrency stays within 4 normal slots plus 2 recovery probes").toBeLessThanOrEqual(6);
    expect(verifyIssued, "unsettled verification reads are not refunded into an unbounded reissue").toBeLessThanOrEqual(6);
    expect(verifyInFlight, "the hung reads are still the only outstanding fence calls").toBeGreaterThan(0);
    timer = globalThis.setTimeout(() => {
      timerFired = true;
    }, 40);
    const timerStarted = Date.now();
    while (!timerFired && Date.now() - timerStarted < 500) await sleep(10);
    process.kill(process.pid, "SIGTERM");
    const sigStarted = Date.now();
    while (!sigtermRan && Date.now() - sigStarted < 500) await sleep(10);
    expect(timerFired, "a timer fires while verification reads hang").toBe(true);
    expect(sigtermRan, "a real SIGTERM callback runs promptly").toBe(true);
    expect(stopClaims, "recovery probes stay on the interval").toBeLessThan(40);
  } finally {
    if (timer !== undefined) globalThis.clearTimeout(timer);
    process.removeListener("SIGTERM", onSigterm);
    host.closeClaims();
  }
}, 15_000);

const RESUME_DB_NOW = Date.parse("2026-11-29T12:00:00.000Z");

// R31-02a: a per-kill_id recovery slot is taken before listIncompleteKills, with a local timeout
// and an abort signal, so periodic ticks cannot stack probes on one kill.
it("R31-02a listIncompleteKills recovery probes dedupe and abort on a local timeout and on signal", async () => {
  let now = RESUME_DB_NOW;
  let writes = 0;
  let lists = 0;
  const signals: Array<{ aborted?: boolean } | undefined> = [];
  const store = {
    timeScale: 0.02,
    nowMs: () => now,
    listIncompleteKills(input?: { signal?: { aborted?: boolean } }) {
      lists += 1;
      signals.push(input?.signal);
      return new Promise(() => undefined);
    },
    resumeKill() {
      writes += 1;
      return new Promise(() => undefined);
    },
  };
  const first = boundedResumeKill(store as never, KILL, now);
  now += 40;
  await expect(first).resolves.toEqual({ kind: "unsettled" });
  expect(writes).toBe(1);
  now += 400;
  const second = boundedResumeKill(store as never, KILL, now);
  const third = boundedResumeKill(store as never, KILL, now);
  await flushTicks(4);
  expect(lists, "overlapping probes share one listIncompleteKills call").toBe(1);
  expect(signals[0], "the probe is started with an abort signal").toBeDefined();
  const raced = await Promise.race([
    Promise.all([second, third]).then(() => "settled" as const),
    sleep(300).then(() => "hung" as const),
  ]);
  expect(raced, "the hung list is bounded by a local timeout").toBe("settled");
  expect(signals[0]?.aborted, "the local timeout aborts the probe signal").toBe(true);
  expect(writes, "a timed-out probe does not start a replacement write").toBe(1);
  now += 500;
  const ctrl = new AbortController();
  const fourth = boundedResumeKill(store as never, KILL, now, ctrl.signal);
  await flushTicks(2);
  expect(lists, "after the backoff a new probe may start").toBe(2);
  ctrl.abort();
  await expect(fourth).resolves.toMatchObject({ kind: "skipped" });
  expect(signals[1]?.aborted, "the caller signal aborts the probe").toBe(true);
  expect(writes).toBe(1);
}, 8_000);

function resumeHost(store: unknown, timeScale = 0.02) {
  return stopLaneHost(store, timeScale, { nowMs: () => (store as { nowMs(): number }).nowMs() });
}

// R31-02b: a listIncompleteKills that resolves after SIGTERM must not call resumeKill.
it("R31-02b a listIncompleteKills that settles after SIGTERM issues no resumeKill", async () => {
  let dbNow = RESUME_DB_NOW;
  let writes = 0;
  let releaseList!: (rows: unknown[]) => void;
  let releaseWrite!: () => void;
  const store = {
    nowMs: () => dbNow,
    claimCommands: () => [],
    completeCommand: () => Promise.resolve({ ok: true }),
    failCommand: () => Promise.resolve({ ok: true }),
    listIncompleteKills() {
      return new Promise<unknown[]>((resolve) => {
        releaseList = resolve;
      });
    },
    resumeKill() {
      writes += 1;
      return new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
    },
  };
  const { host, ports } = resumeHost(store);
  const first = ports.resumeKill!(KILL);
  dbNow += 40;
  await expect(first).resolves.toEqual({ kind: "unsettled" });
  expect(writes).toBe(1);
  let fire!: () => void;
  const exit = serveUntilSignal({
    nodeEnv: "test",
    host,
    signals: {
      once(event: "SIGINT" | "SIGTERM", listener: () => void) {
        if (event === "SIGTERM") fire = listener;
      },
    },
  });
  dbNow += 400;
  const second = ports.resumeKill!(KILL);
  await flushTicks(4);
  fire();
  await flushTicks(4);
  releaseList([{ kill_id: KILL, registered_at: new Date(RESUME_DB_NOW - 60_000).toISOString() }]);
  await flushTicks(8);
  try {
    expect(writes, "a late list after SIGTERM starts no replacement resumeKill").toBe(1);
    await expect(second).resolves.toMatchObject({ kind: "skipped" });
  } finally {
    releaseWrite();
    await Promise.race([exit, sleep(8_000)]);
    host.closeClaims();
  }
}, 15_000);

// R31-02c: replacement B may settle first, but unsettled A stays in the shutdown drain.
it("R31-02c SIGTERM does not dispose or exit 0 while replaced resumeKill A is still unsettled", async () => {
  let dbNow = RESUME_DB_NOW;
  let writes = 0;
  let disposed = false;
  let releaseB!: (value: unknown) => void;
  const writeB = new Promise((resolve) => {
    releaseB = resolve;
  });
  const store = {
    nowMs: () => dbNow,
    claimCommands: () => [],
    completeCommand: () => Promise.resolve({ ok: true }),
    failCommand: () => Promise.resolve({ ok: true }),
    listIncompleteKills: () => Promise.resolve([
      { kill_id: KILL, registered_at: new Date(RESUME_DB_NOW - 60_000).toISOString() },
    ]),
    resumeKill() {
      writes += 1;
      if (writes === 1) return new Promise(() => undefined);
      return writeB;
    },
    async dispose() {
      disposed = true;
    },
  };
  const { host, ports } = resumeHost(store);
  const first = ports.resumeKill!(KILL);
  dbNow += 40;
  await expect(first).resolves.toEqual({ kind: "unsettled" });
  dbNow += 400;
  const second = ports.resumeKill!(KILL);
  await flushTicks(4);
  expect(writes, "the abandoned slot is replaced by one fresh write").toBe(2);
  releaseB({ goal_ids: [GOAL] });
  await second;
  await flushTicks(8);
  expect(pendingResumeWrites(store).length, "A remains in the shutdown drain after B settles").toBeGreaterThan(0);
  let fire!: () => void;
  const exit = serveUntilSignal({
    nodeEnv: "test",
    host,
    signals: {
      once(event: "SIGINT" | "SIGTERM", listener: () => void) {
        if (event === "SIGTERM") fire = listener;
      },
    },
  });
  fire();
  const code = await exit;
  expect(disposed, "store.dispose waits until A settles or the drain budget fails").toBe(false);
  expect(code, "an unsettled replaced write does not exit 0").not.toBe(0);
  host.closeClaims();
}, 20_000);
