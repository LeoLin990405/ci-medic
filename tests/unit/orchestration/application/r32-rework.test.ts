// R32 rework: paced stop-verification recovery when four hung assertCommandLive reads block a
// queued stop (R32-01); one shared listIncompleteKills flight with a C2 read budget and a hard cap
// on unsettled resumeKill writes (R32-02); shutdown drains recovery claimCommands and
// emergencyFlushInflight (R32-03).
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

const OUTBOX_D = "o_01ARZ3NDEKTSV4RRFFQ69G5FDV";
const OUTBOX_E = "o_01ARZ3NDEKTSV4RRFFQ69G5FEV";
const KILL_B = "kill-0123456789abcdef0123456789abcdee";
const RESUME_DB_NOW = Date.parse("2026-11-29T12:00:00.000Z");
const stopRow = (outbox: string, token: string) => ({
  goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: outbox, claim_token: token, task_id: TASK,
});

const liveFacts = { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };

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
      contextBuilder: { build() { return { prompt_version: "p32", system: "s", user: "u" }; } },
      holder: "host-r32",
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

// R32-01a: four old assertCommandLive reads never settle, but a new fence call answers. The queued
// 5th valid stop is verified and executed. Total unsettled fence reads stay <= 6, and a
// claimCommands [] does not refund the hung slots.
it("R32-01a a paced recovery fence verifies and executes the 5th stop while four old reads stay hung", async () => {
  let verifyIssued = 0;
  let verifyInFlight = 0;
  let maxVerify = 0;
  let releaseFirst!: (rows: unknown[]) => void;
  const firstPull = new Promise<unknown[]>((resolve) => {
    releaseFirst = resolve;
  });
  const completed: string[] = [];
  let stopClaims = 0;
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopClaims += 1;
      if (stopClaims === 1) return firstPull;
      return Promise.resolve([]);
    },
    assertCommandLive(_outboxId: string, token: string) {
      verifyIssued += 1;
      verifyInFlight += 1;
      maxVerify = Math.max(maxVerify, verifyInFlight);
      if (token === "tok-valid") {
        verifyInFlight -= 1;
        return Promise.resolve(liveFacts);
      }
      return new Promise(() => undefined);
    },
    completeCommand(_outboxId: string, token: string) {
      completed.push(token);
      return Promise.resolve({ ok: true });
    },
    failCommand() {
      return Promise.resolve({ ok: true });
    },
  };
  const { host } = stopLaneHost(store, 0.05);
  try {
    host.doorbell();
    await sleep(40);
    releaseFirst([
      stopRow(OUTBOX, "tok-s1"),
      stopRow(OUTBOX_B, "tok-s2"),
      stopRow(OUTBOX_C, "tok-s3"),
      stopRow(OUTBOX_D, "tok-s4"),
      stopRow(OUTBOX_E, "tok-valid"),
    ]);
    const started = Date.now();
    while (!completed.includes("tok-valid") && Date.now() - started < 8_000) await sleep(50);
    expect(completed, "the 5th valid stop is fence-verified and executed").toEqual(["tok-valid"]);
    expect(maxVerify, "unsettled verification reads stay within 4 normal + 2 recovery").toBeLessThanOrEqual(6);
    expect(verifyIssued, "recovery does not reissue an unbounded number of fence reads").toBeLessThanOrEqual(6);
    expect(verifyInFlight, "the four old reads stay unsettled and are not refunded").toBeGreaterThanOrEqual(4);
  } finally {
    host.closeClaims();
  }
}, 15_000);

// R32-01b: every assertCommandLive, including recovery probes, hangs. Unsettled fence reads never
// exceed 6. The host logs a fatal degraded error and runs a controlled stop / lease release
// instead of polling claimCommands for the claim lease.
it("R32-01b hung recovery probes cap unsettled fence reads at 6 and stop the host", async () => {
  let verifyIssued = 0;
  let verifyInFlight = 0;
  let maxVerify = 0;
  let stopClaims = 0;
  let disposed = false;
  let released = 0;
  const logs: string[] = [];
  let releaseFirst!: (rows: unknown[]) => void;
  const firstPull = new Promise<unknown[]>((resolve) => {
    releaseFirst = resolve;
  });
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopClaims += 1;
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
    failCommand() {
      return Promise.resolve({ ok: true });
    },
    releaseLease() {
      released += 1;
      return Promise.resolve(true);
    },
    async dispose() {
      disposed = true;
    },
  };
  const { host } = stopLaneHost(store, 0.05, {
    executorLogger: {
      info() {},
      warn() {},
      error(line: string) {
        logs.push(line);
      },
    },
  });
  try {
    host.doorbell();
    await sleep(40);
    releaseFirst([
      stopRow(OUTBOX, "tok-s1"),
      stopRow(OUTBOX_B, "tok-s2"),
      stopRow(OUTBOX_C, "tok-s3"),
      stopRow(OUTBOX_D, "tok-s4"),
      stopRow(OUTBOX_E, "tok-valid"),
    ]);
    const started = Date.now();
    while (logs.length === 0 && Date.now() - started < 8_000) await sleep(50);
    expect(maxVerify, "unsettled verification reads never exceed 6").toBeLessThanOrEqual(6);
    expect(verifyIssued, "recovery probes do not stack past the total ceiling").toBeLessThanOrEqual(6);
    expect(verifyInFlight, "the hung reads are still outstanding").toBeGreaterThan(0);
    expect(logs.some((line) => line.includes("stop_verify.unrecoverable")), "fatal degraded verification is logged").toBe(true);
    expect(disposed || released > 0, "controlled shutdown releases the lease or disposes the store").toBe(true);
    const claimsAtStop = stopClaims;
    await sleep(400);
    expect(stopClaims - claimsAtStop, "the host does not keep claiming after the fatal stop").toBeLessThan(5);
  } finally {
    host.closeClaims();
  }
}, 15_000);

const incompleteRow = (killId: string) => ({
  kill_id: killId,
  registered_at: new Date(RESUME_DB_NOW - 60_000).toISOString(),
});

// R32-02a: a listIncompleteKills reply at 650ms is inside C2's 5s read budget. The host must
// honor it and resume the kill, not drop it on a 500ms local cutoff.
it("R32-02a a 650ms listIncompleteKills reply within the C2 5s budget calls resumeKill", async () => {
  let now = RESUME_DB_NOW;
  let writes = 0;
  const store = {
    // 5000ms * 0.2 = 1000ms C2 budget, which still covers a 650ms reply. The old 500ms cutoff does not.
    timeScale: 0.2,
    nowMs: () => now,
    listIncompleteKills() {
      return new Promise<unknown[]>((resolve) => {
        globalThis.setTimeout(() => resolve([incompleteRow(KILL)]), 650);
      });
    },
    resumeKill() {
      writes += 1;
      if (writes === 1) return new Promise(() => undefined);
      return Promise.resolve({ goal_ids: [GOAL] });
    },
  };
  const first = boundedResumeKill(store as never, KILL, now);
  now += 40;
  await expect(first).resolves.toEqual({ kind: "unsettled" });
  expect(writes, "the first resume is the original write").toBe(1);
  now += 4_000;
  const second = boundedResumeKill(store as never, KILL, now);
  await expect(second).resolves.toMatchObject({ kind: "committed" });
  expect(writes, "the in-budget list reply starts the replacement resumeKill").toBe(2);
}, 8_000);

// R32-02b: a list that ignores abort is shared across kill ids and periodic ticks, and the
// underlying calls stay at or below 2 even after five ticks.
it("R32-02b hung listIncompleteKills across 5 ticks and two kill ids issues at most 2 list calls", async () => {
  let now = RESUME_DB_NOW;
  let lists = 0;
  const store = {
    timeScale: 0.02,
    nowMs: () => now,
    listIncompleteKills() {
      lists += 1;
      return new Promise(() => undefined);
    },
    resumeKill() {
      return new Promise(() => undefined);
    },
  };
  const primed = [
    boundedResumeKill(store as never, KILL, now),
    boundedResumeKill(store as never, KILL_B, now),
  ];
  now += 40;
  await Promise.all(primed);
  expect(lists, "the initial writes do not list").toBe(0);
  for (let tick = 0; tick < 5; tick += 1) {
    now += 400;
    const tickCalls = [
      boundedResumeKill(store as never, KILL, now),
      boundedResumeKill(store as never, KILL_B, now),
    ];
    await Promise.race([Promise.all(tickCalls), sleep(250)]);
  }
  expect(lists, "five ticks and two kill ids share at most 2 unsettled list calls").toBeLessThanOrEqual(2);
}, 8_000);

// R32-02c: A and B both stay unsettled. Later 15s ticks must not launch C, D, E.
it("R32-02c two hung resumeKill writes stay at size 2 across five abandonment windows", async () => {
  let now = RESUME_DB_NOW;
  let writes = 0;
  const store = {
    timeScale: 0.02,
    nowMs: () => now,
    listIncompleteKills: () => Promise.resolve([incompleteRow(KILL)]),
    resumeKill() {
      writes += 1;
      return new Promise(() => undefined);
    },
  };
  const first = boundedResumeKill(store as never, KILL, now);
  now += 40;
  await expect(first).resolves.toEqual({ kind: "unsettled" });
  const sizes: number[] = [];
  for (let tick = 0; tick < 5; tick += 1) {
    now += 400;
    const next = boundedResumeKill(store as never, KILL, now);
    await Promise.race([next, sleep(250)]);
    sizes.push(pendingResumeWrites(store).length);
  }
  expect(writes, "only the original write and one replacement are issued").toBe(2);
  expect(sizes, "pending resume writes never grow past A and B").toEqual([2, 2, 2, 2, 2]);
}, 8_000);

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function until(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the shutdown subject");
    await sleep(15);
  }
}

const signalSource = (arm: (fire: () => void) => void) => ({
  once(event: "SIGINT" | "SIGTERM", listener: () => void) {
    if (event === "SIGTERM") arm(listener);
  },
});

// R32-03a: a recovery claimCommands still in flight at SIGTERM is part of the drain. It settles
// inside the budget, then the host disposes and exits 0.
it("R32-03a a delayed recovery claimCommands settles before dispose and exit 0", async () => {
  const order: string[] = [];
  const wedges = [0, 1, 2, 3].map(() => deferred<unknown[]>());
  const probe = deferred<unknown[]>();
  let stopPulls = 0;
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopPulls += 1;
      const wedge = wedges[stopPulls - 1];
      if (wedge !== undefined) return wedge.promise;
      return probe.promise.then((rows) => {
        order.push("claim");
        return rows;
      });
    },
    completeCommand() {
      return Promise.resolve({ ok: true });
    },
    failCommand() {
      return Promise.resolve({ ok: true });
    },
    async releaseLease() {
      return true;
    },
    async dispose() {
      order.push("dispose");
    },
  };
  const { host } = stopLaneHost(store, 0.05);
  host.doorbell();
  for (let poll = 0; poll < 30 && stopPulls < 4; poll += 1) {
    await sleep(10);
    host.doorbell();
  }
  expect(stopPulls, "four stop pulls wedge the lane").toBe(4);
  await sleep(2_100);
  host.doorbell();
  await sleep(40);
  expect(stopPulls, "the recovery boundary issued claimCommands").toBe(5);
  host.closeClaims();
  for (const wedge of wedges) wedge.resolve([]);
  await flushTicks(8);
  let fire: (() => void) | undefined;
  const exit = serveUntilSignal({
    nodeEnv: "test",
    host,
    signals: signalSource((listener) => {
      fire = listener;
    }),
  });
  fire?.();
  await sleep(150);
  probe.resolve([]);
  await expect(exit).resolves.toBe(0);
  expect(order, "dispose follows the recovery claim settling").toEqual(["claim", "dispose"]);
}, 20_000);

// R32-03b: the same recovery claim never settles. Past the drain and lease-settle budget the
// host must not dispose and must not exit 0.
it("R32-03b a hung recovery claimCommands does not dispose or exit 0", async () => {
  const wedges = [0, 1, 2, 3].map(() => deferred<unknown[]>());
  let stopPulls = 0;
  let disposed = false;
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopPulls += 1;
      const wedge = wedges[stopPulls - 1];
      if (wedge !== undefined) return wedge.promise;
      return new Promise(() => undefined);
    },
    completeCommand() {
      return Promise.resolve({ ok: true });
    },
    failCommand() {
      return Promise.resolve({ ok: true });
    },
    async releaseLease() {
      return true;
    },
    async dispose() {
      disposed = true;
    },
  };
  const { host } = stopLaneHost(store, 0.05);
  host.doorbell();
  for (let poll = 0; poll < 30 && stopPulls < 4; poll += 1) {
    await sleep(10);
    host.doorbell();
  }
  expect(stopPulls, "four stop pulls wedge the lane").toBe(4);
  await sleep(2_100);
  host.doorbell();
  await sleep(40);
  expect(stopPulls, "the recovery boundary issued claimCommands").toBe(5);
  host.closeClaims();
  for (const wedge of wedges) wedge.resolve([]);
  await flushTicks(8);
  let fire: (() => void) | undefined;
  const exit = serveUntilSignal({
    nodeEnv: "test",
    host,
    signals: signalSource((listener) => {
      fire = listener;
    }),
  });
  fire?.();
  await expect(exit).resolves.not.toBe(0);
  expect(disposed, "a hung recovery claim is not a clean drain").toBe(false);
}, 20_000);

const emergencyStore = (
  flush: () => Promise<void>,
  onDispose: () => void,
  onOpen: () => void,
) => ({
  claimCommands() {
    return Promise.resolve([]);
  },
  completeCommand() {
    return Promise.resolve({ ok: true });
  },
  failCommand() {
    return Promise.resolve({ ok: true });
  },
  async acquireLease() {
    return { epoch: 1 };
  },
  async releaseLease() {
    return true;
  },
  readEvents() {
    return [];
  },
  readEmergencyFacts() {
    return {};
  },
  async withGoalTx(_goal: string, _lease: unknown, run: (tx: object) => Promise<unknown>) {
    return run({
      getCursor: () => 0,
      readGoal: () => ({}),
      now: () => "2026-11-29T12:00:00.000Z",
    });
  },
  withEmergencyTx() {
    onOpen();
    return flush();
  },
  async dispose() {
    onDispose();
  },
});

// R32-03c: emergencyFlushInflight is in the same drain. A flush that settles after SIGTERM and
// inside the budget is disposed only afterwards, then the process exits 0.
it("R32-03c a delayed emergency flush settles before dispose and exit 0", async () => {
  const order: string[] = [];
  const flush = deferred<void>();
  let opened = false;
  const store = emergencyStore(
    () => flush.promise.then(() => {
      order.push("flush");
    }),
    () => {
      order.push("dispose");
    },
    () => {
      opened = true;
    },
  );
  const { host, ports } = stopLaneHost(store, 0.05);
  void ports.reportRunawayBreach(GOAL, {
    code: "SystemLoop",
    detector: "causation_depth",
    observed: 9,
    threshold: 8,
  });
  await until(() => opened, 4_000);
  let fire: (() => void) | undefined;
  const exit = serveUntilSignal({
    nodeEnv: "test",
    host,
    signals: signalSource((listener) => {
      fire = listener;
    }),
  });
  fire?.();
  await sleep(150);
  flush.resolve();
  await expect(exit).resolves.toBe(0);
  expect(order, "dispose follows the emergency flush settling").toEqual(["flush", "dispose"]);
}, 20_000);

// R32-03d: the emergency flush never settles. Past the drain and lease-settle budget the host
// must not dispose and must not exit 0.
it("R32-03d a hung emergency flush does not dispose or exit 0", async () => {
  let opened = false;
  let disposed = false;
  const store = emergencyStore(
    () => new Promise(() => undefined),
    () => {
      disposed = true;
    },
    () => {
      opened = true;
    },
  );
  const { host, ports } = stopLaneHost(store, 0.05);
  void ports.reportRunawayBreach(GOAL, {
    code: "SystemLoop",
    detector: "causation_depth",
    observed: 9,
    threshold: 8,
  });
  await until(() => opened, 4_000);
  let fire: (() => void) | undefined;
  const exit = serveUntilSignal({
    nodeEnv: "test",
    host,
    signals: signalSource((listener) => {
      fire = listener;
    }),
  });
  fire?.();
  await expect(exit).resolves.not.toBe(0);
  expect(disposed, "a hung emergency flush is not a clean drain").toBe(false);
}, 20_000);
