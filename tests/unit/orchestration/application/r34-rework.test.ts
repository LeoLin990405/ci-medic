// R34 rework: cross-episode stop verification and the combined stop-claim ceiling (R34-01);
// listIncompleteKills keeps its receiver and its own 5s budget (R34-02); caught-up C3
// allowed_tools are intersected under the lock (R34-03); a second external signal exits 130
// during an internal drain, and executor self-check keeps a 250ms cadence (R34-04).
import { afterEach, expect, it } from "vitest";
import { buildLiveHostPorts } from "../../../../src/orchestration/application/live-host-ports.js";
import { createOrchestrationHost, serveUntilSignal, startHostTicker } from "../../../../src/orchestration/application/host.js";
import { prepareTurn } from "../../../../src/orchestration/application/turn.js";
import { flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { GOAL, KILL, OUTBOX, OUTBOX_B, OUTBOX_C, TASK } from "./r7-ids.js";

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason);
});

afterEach(async () => {
  await flushTicks(8);
  try {
    expect(unhandled, "no unhandled promise rejection").toEqual([]);
  } finally {
    unhandled.length = 0;
  }
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => {
  globalThis.setTimeout(resolve, ms);
});

const OUTBOX_D = "o_01ARZ3NDEKTSV4RRFFQ69G5FDV";
const OUTBOX_E = "o_01ARZ3NDEKTSV4RRFFQ69G5FEV";
const OUTBOX_F = "o_01ARZ3NDEKTSV4RRFFQ69G5FFV";
const OUTBOX_G = "o_01ARZ3NDEKTSV4RRFFQ69G5FGV";
const deadFacts = { live: false, kill_requested: false, goal_terminal: false, stop_requested: false };
const stopRow = (outbox: string, token: string) => ({
  goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: outbox, claim_token: token, task_id: TASK,
});

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function stopLaneHost(store: unknown, timeScale?: number, extra: Record<string, unknown> = {}) {
  const registry = wireTestRegistry();
  const hooks = { wake: () => {}, unsubs: [] as Array<() => void> };
  const ports = buildLiveHostPorts(
    {
      store,
      executors: { get: (kind: string) => registry.create(kind).port },
      faults: { hit() {}, async pause() {} },
      machine: {
        rehydrate() { return {}; },
        step() { return { state: {}, effects: [] }; },
        projection() { return { state: "working", needs_turn: false }; },
        emergencyStop() { return []; },
      },
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p34", system: "s", user: "u" }; } },
      holder: "host-r34",
      ...(timeScale !== undefined ? { timeScale } : {}),
      maxWorkers: 2,
      ...extra,
    } as never,
    hooks,
  );
  const host = createOrchestrationHost(ports);
  hooks.wake = () => host.doorbell();
  return { host, ports };
}

function signalHub() {
  const listeners: Record<"SIGINT" | "SIGTERM", Array<() => void>> = { SIGINT: [], SIGTERM: [] };
  return {
    signals: {
      once(event: "SIGINT" | "SIGTERM", listener: () => void) {
        listeners[event].push(listener);
      },
    },
    fire(event: "SIGINT" | "SIGTERM") {
      for (const listener of [...listeners[event]]) listener();
    },
  };
}

const registeredKill = () => ({
  kill_id: KILL,
  registered_at: new Date(Date.now() - 60_000).toISOString(),
  pending_goal_ids: [GOAL],
});

function baseStore(extra: Record<string, unknown> = {}) {
  return {
    claimCommands() {
      return Promise.resolve([]);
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
    async dispose() {},
    listGoalsToAdvance() {
      return [];
    },
    ...extra,
  };
}

// R34-01a: four hung ordinary verifications, hung recovery A, settled live:false B, hung recovery C.
// A and C occupy both recovery slots across episodes. Once each has passed its own 5s budget the
// host must log stop_verify.unrecoverable and enter controlled shutdown.
it("R34-01 cross-episode hung recovery slots shut the host down after each 5s budget", async () => {
  let releaseFirst!: (rows: unknown[]) => void;
  const firstPull = new Promise<unknown[]>((resolve) => {
    releaseFirst = resolve;
  });
  const logs: string[] = [];
  const startedAt = new Map<string, number>();
  let stopClaims = 0;
  let disposed = 0;
  const store = baseStore({
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopClaims += 1;
      if (stopClaims === 1) return firstPull;
      return Promise.resolve([]);
    },
    assertCommandLive(_outboxId: string, token: string) {
      if (!startedAt.has(token)) startedAt.set(token, Date.now());
      if (token === "tok-b") return Promise.resolve(deadFacts);
      return new Promise(() => undefined);
    },
    async dispose() {
      disposed += 1;
    },
  });
  const { host } = stopLaneHost(store, 0.5, {
    executorLogger: {
      info() {},
      warn() {},
      error(line: string) {
        logs.push(line);
      },
    },
  });
  const hub = signalHub();
  let stopped = false;
  const exit = serveUntilSignal({
    nodeEnv: "test",
    host,
    signals: hub.signals,
    schedule(tick) {
      const handle = globalThis.setInterval(() => {
        if (!stopped) tick(Date.now());
      }, 40);
      return () => {
        stopped = true;
        globalThis.clearInterval(handle);
      };
    },
  });
  let code: number | "pending" = "pending";
  void exit.then((value) => {
    code = value;
  });
  host.doorbell();
  await sleep(200);
  releaseFirst([
    stopRow(OUTBOX, "tok-o1"),
    stopRow(OUTBOX_B, "tok-o2"),
    stopRow(OUTBOX_C, "tok-o3"),
    stopRow(OUTBOX_D, "tok-o4"),
    stopRow(OUTBOX_E, "tok-a"),
    stopRow(OUTBOX_F, "tok-b"),
    stopRow(OUTBOX_G, "tok-c"),
  ]);
  const budgetMs = 2_500;
  const started = Date.now();
  while (code === "pending" && Date.now() - started < 16_000) await sleep(50);
  const fatalAt = Date.now();
  expect(logs.some((line) => line.includes("stop_verify.unrecoverable")), "both hung recovery slots are fatal").toBe(true);
  expect(code, "controlled shutdown exits non-zero without an external signal").toBe(1);
  const aAt = startedAt.get("tok-a");
  const cAt = startedAt.get("tok-c");
  expect(aAt, "recovery A was issued").toEqual(expect.any(Number));
  expect(cAt, "recovery C was issued").toEqual(expect.any(Number));
  expect(fatalAt - (aAt as number), "A had passed its own 5s budget").toBeGreaterThanOrEqual(budgetMs - 50);
  expect(fatalAt - (cAt as number), "C had passed its own 5s budget").toBeGreaterThanOrEqual(budgetMs - 50);
  expect(disposed, "the formal shutdown disposes once").toBe(1);
  expect(stopped, "the ticker stops").toBe(true);
}, 20_000);

// R34-01b: ordinary stop claims saturate, then hung recovery claims. The combined unsettled
// stop-lane claimCommands stay <= 6 and the host enters controlled shutdown.
it("R34-01 hung recovery claims stay within the combined stop-claim ceiling and shut down", async () => {
  const logs: string[] = [];
  let stopClaims = 0;
  let maxStopClaims = 0;
  const store = baseStore({
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopClaims += 1;
      maxStopClaims = Math.max(maxStopClaims, stopClaims);
      return new Promise(() => undefined);
    },
  });
  const { host } = stopLaneHost(store, 1, {
    executorLogger: {
      info() {},
      warn() {},
      error(line: string) {
        logs.push(line);
      },
    },
  });
  const hub = signalHub();
  const exit = serveUntilSignal({
    nodeEnv: "test",
    host,
    signals: hub.signals,
    schedule(tick) {
      const handle = globalThis.setInterval(() => tick(Date.now()), 50);
      return () => {
        globalThis.clearInterval(handle);
      };
    },
  });
  let code: number | "pending" = "pending";
  void exit.then((value) => {
    code = value;
  });
  host.doorbell();
  const started = Date.now();
  while (code === "pending" && Date.now() - started < 12_000) await sleep(50);
  expect(maxStopClaims, "ordinary plus recovery unsettled stop claims stay within 6").toBeLessThanOrEqual(6);
  expect(maxStopClaims, "recovery claims were issued after the ordinary cap").toBeGreaterThan(4);
  expect(logs.some((line) => line.includes("stop_lane.unrecoverable")), "exhausted recovery claims are fatal").toBe(true);
  expect(code, "the host enters controlled shutdown").toBe(1);
}, 20_000);

// R34-02a: a stateful listIncompleteKills reads this.tenant and the registered kill reaches resumeKill.
it("R34-02 listIncompleteKills keeps its store receiver and reaches resumeKill", async () => {
  let resumed = 0;
  let seenTenant = "";
  const store = baseStore({
    tenant: "tenant-r34",
    timeScale: 1,
    nowMs: () => Date.now(),
    listIncompleteKills(this: { tenant?: string }) {
      seenTenant = this.tenant ?? "";
      if (this.tenant !== "tenant-r34") return [];
      return [registeredKill()];
    },
    resumeKill() {
      resumed += 1;
      return Promise.resolve({ goal_ids: [GOAL] });
    },
  });
  const { host } = stopLaneHost(store, 1);
  try {
    const started = Date.now();
    host.tick(started);
    while (resumed === 0 && Date.now() - started < 3_000) {
      await sleep(50);
      host.tick(Date.now());
    }
    expect(seenTenant, "the store method reads its own tenant").toBe("tenant-r34");
    expect(resumed, "the registered kill reaches resumeKill").toBeGreaterThan(0);
  } finally {
    host.closeClaims();
  }
}, 8_000);

// R34-02b: two 3.5s listings are inside the 5s storage budget. The caller must not cancel them
// or shut the host down, and the registered kill reaches resumeKill.
it("R34-02 two 3.5s kill listings settle inside 5s and resume without shutdown", async () => {
  const logs: string[] = [];
  const aborted: boolean[] = [];
  let resumed = 0;
  const store = baseStore({
    timeScale: 1,
    nowMs: () => Date.now(),
    listIncompleteKills(input?: { signal?: { aborted?: boolean } }) {
      return new Promise((resolve) => {
        globalThis.setTimeout(() => {
          aborted.push(input?.signal?.aborted === true);
          resolve([registeredKill()]);
        }, 3_500);
      });
    },
    resumeKill() {
      resumed += 1;
      return Promise.resolve({ goal_ids: [GOAL] });
    },
  });
  const { host } = stopLaneHost(store, 1, {
    executorLogger: {
      info() {},
      warn() {},
      error(line: string) {
        logs.push(line);
      },
    },
  });
  const hub = signalHub();
  const exit = serveUntilSignal({
    nodeEnv: "test",
    host,
    signals: hub.signals,
    schedule(tick) {
      const handle = globalThis.setInterval(() => tick(Date.now()), 100);
      return () => {
        globalThis.clearInterval(handle);
      };
    },
  });
  let code: number | "pending" = "pending";
  void exit.then((value) => {
    code = value;
  });
  const started = Date.now();
  while ((aborted.length < 2 || resumed === 0) && code === "pending" && Date.now() - started < 9_000) await sleep(50);
  expect(aborted.length, "both slow listings answered").toBe(2);
  expect(aborted.every((flag) => flag === false), "a 3.5s read is not cancelled inside its 5s budget").toBe(true);
  expect(resumed, "the settled listing calls resumeKill").toBeGreaterThan(0);
  expect(logs.some((line) => line.includes("kill_list.unrecoverable")), "in-budget reads are not fatal").toBe(false);
  expect(code, "the host stays up").toBe("pending");
  host.closeClaims();
}, 15_000);

// R34-02c: two reads that ignore abort and stay unsettled past their own 5s budgets are fatal.
it("R34-02 two kill listings hung past their own 5s budgets shut the host down", async () => {
  const logs: string[] = [];
  const starts: number[] = [];
  let disposed = 0;
  const store = baseStore({
    timeScale: 1,
    nowMs: () => Date.now(),
    listIncompleteKills() {
      starts.push(Date.now());
      return new Promise(() => undefined);
    },
    resumeKill() {
      return Promise.resolve({ goal_ids: [GOAL] });
    },
    async dispose() {
      disposed += 1;
    },
  });
  const { host } = stopLaneHost(store, 1, {
    executorLogger: {
      info() {},
      warn() {},
      error(line: string) {
        logs.push(line);
      },
    },
  });
  const hub = signalHub();
  const exit = serveUntilSignal({
    nodeEnv: "test",
    host,
    signals: hub.signals,
    schedule(tick) {
      const handle = globalThis.setInterval(() => tick(Date.now()), 100);
      return () => {
        globalThis.clearInterval(handle);
      };
    },
  });
  let code: number | "pending" = "pending";
  void exit.then((value) => {
    code = value;
  });
  const started = Date.now();
  while (code === "pending" && Date.now() - started < 12_000) await sleep(50);
  const fatalAt = Date.now();
  expect(starts.length, "both unsettled slots were issued and no third read slipped out").toBeGreaterThanOrEqual(2);
  expect(starts.length, "the shared ceiling stays at two underlying reads").toBeLessThanOrEqual(2);
  expect(fatalAt - (starts[0] as number), "slot 1 had passed its own 5s budget").toBeGreaterThanOrEqual(5_000 - 50);
  expect(fatalAt - (starts[1] as number), "slot 2 had passed its own 5s budget").toBeGreaterThanOrEqual(5_000 - 50);
  expect(logs.some((line) => line.includes("kill_list.unrecoverable")), "exhaustion is logged").toBe(true);
  expect(code, "controlled shutdown exits non-zero").toBe(1);
  expect(disposed, "formal shutdown disposes once").toBe(1);
}, 20_000);

function openView(extra: Record<string, unknown> = {}) {
  return {
    goal_id: GOAL,
    kill_requested: false,
    terminal: false,
    needs_turn: true,
    narrow_tools: false,
    phase: "classify",
    attempt: 1,
    awaiting_seq: 3,
    max_tokens: 100_000,
    spent_tokens: 0,
    max_agent_turns: 4,
    spent_agent_turns: 0,
    turn_token_reserve: 60_000,
    turn_timeout_ms: 800,
    ...extra,
  };
}

// R34-03a: the builder returns a superset. narrowed effective is ["stop"], so runTurn receives only that.
it("R34-03 a builder superset is intersected to the narrowed effective tools", async () => {
  const requests: Array<{ allowed_tools?: readonly string[]; tool_mode?: string }> = [];
  await prepareTurn({
    view: openView({ narrow_tools: true, phase: "classify" }),
    newTurnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FDV",
    store: {
      withGoalTx(_goalId: string, run: (tx: { append: () => void }) => unknown) {
        return run({ append() {} });
      },
    },
    builder: {
      build() {
        return {
          prompt_version: "p34",
          allowed_tools: ["classify", "stop"],
          system: "s",
          user: "u",
        };
      },
    },
    runtime: {
      runTurn(request: { allowed_tools?: readonly string[]; tool_mode?: string }) {
        requests.push({ allowed_tools: request.allowed_tools, tool_mode: request.tool_mode });
      },
    },
  });
  expect(requests, "runTurn receives only the caught-up permission set").toEqual([
    { allowed_tools: ["stop"], tool_mode: "narrowed" },
  ]);
});

// R34-03b: a small Goal's first recover allows retry and stop, never replan (C3-SM-02a).
it("R34-03 a small goal first recover excludes replan", async () => {
  const requests: Array<{ allowed_tools?: readonly string[] }> = [];
  const built: string[][] = [];
  const view = openView({ phase: "recover", size: "small", retried: false });
  await prepareTurn({
    view,
    newTurnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FEV",
    allowedTools(state: unknown) {
      const record = typeof state === "object" && state !== null ? state as { phase?: string; size?: string; retried?: boolean } : {};
      if (record.phase === "recover" && record.size === "small" && record.retried !== true) return ["retry", "stop"];
      if (record.phase === "recover") return ["retry", "replan", "stop"];
      return ["stop"];
    },
    store: {
      withGoalTx(_goalId: string, run: (tx: { append: () => void }) => unknown) {
        return run({ append() {} });
      },
    },
    builder: {
      build(input: { allowed_tools?: readonly string[] }) {
        built.push([...(input.allowed_tools ?? [])]);
        return {
          prompt_version: "p34",
          allowed_tools: ["retry", "replan", "stop"],
          system: "s",
          user: "u",
        };
      },
    },
    runtime: {
      runTurn(request: { allowed_tools?: readonly string[] }) {
        requests.push({ allowed_tools: request.allowed_tools });
      },
    },
  });
  expect(built[0], "the builder is shown the caught-up small-recover set").toEqual(["retry", "stop"]);
  expect(requests, "runTurn does not receive replan").toEqual([{ allowed_tools: ["retry", "stop"] }]);
});

// R34-04a: internal fatal shutdown is already draining. The first external signal joins it.
// The second exits 130 within 500ms, and the lease pipeline runs once.
it("R34-04 a second external signal during internal shutdown exits 130", async () => {
  const gate = deferred<void>();
  let paused = false;
  let disposeCalls = 0;
  let releaseCalls = 0;
  const store = baseStore({
    timeScale: 0.05,
    nowMs: () => Date.now(),
    listIncompleteKills() {
      return new Promise(() => undefined);
    },
    async releaseLease() {
      releaseCalls += 1;
      return true;
    },
    async dispose() {
      disposeCalls += 1;
    },
  });
  const { host } = stopLaneHost(store, 0.05, {
    faults: {
      hit() {},
      pause(point: string) {
        if (point !== "shutdown.waiting_tx") return Promise.resolve();
        paused = true;
        return gate.promise;
      },
    },
  });
  const hub = signalHub();
  const exit = serveUntilSignal({
    nodeEnv: "test",
    host,
    signals: hub.signals,
    schedule(tick) {
      const handle = globalThis.setInterval(() => tick(Date.now()), 40);
      return () => {
        globalThis.clearInterval(handle);
      };
    },
  });
  let code: number | "pending" = "pending";
  void exit.then((value) => {
    code = value;
  });
  const started = Date.now();
  while (!paused && Date.now() - started < 8_000) await sleep(20);
  expect(paused, "internal shutdown is waiting in the drain").toBe(true);
  hub.fire("SIGTERM");
  await sleep(200);
  expect(code, "the first external signal joins the active drain").toBe("pending");
  expect(releaseCalls + disposeCalls, "the first signal does not release leases again").toBe(0);
  const signaledAt = Date.now();
  hub.fire("SIGINT");
  const deadline = Date.now() + 500;
  while (code === "pending" && Date.now() < deadline) await sleep(10);
  expect(Date.now() - signaledAt, "the second signal exits within 500ms").toBeLessThan(500);
  expect(code, "the second external signal exits 130").toBe(130);
  gate.resolve();
  await sleep(300);
  expect(disposeCalls, "the shared pipeline disposes once").toBe(1);
  expect(releaseCalls, "no held lease is released twice").toBeLessThanOrEqual(1);
}, 15_000);

// R34-04b: the formal 100ms ticker, with no doorbell, self-checks the executor about every 250ms.
it("R34-04 executor self-check fires about every 250ms from the formal ticker", async () => {
  const stamps: number[] = [];
  const host = createOrchestrationHost({
    renewLease() {},
    advanceGoal() {},
    listGoalsToAdvance() {
      return [];
    },
    writeHeartbeat() {},
    listKillPending() {
      return [];
    },
    tryLock() {
      return true;
    },
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() {
      return [];
    },
    resumeKill() {},
    claim() {
      return undefined;
    },
    execute() {},
    recover() {},
    executorWake() {
      stamps.push(Date.now());
    },
  });
  const stop = startHostTicker({
    intervalMs: 100,
    setTimer(fn, ms) {
      return globalThis.setTimeout(fn, ms) as unknown as number;
    },
    clearTimer(handle) {
      globalThis.clearTimeout(handle);
    },
    tick() {
      host.tick(Date.now());
    },
    onError() {},
  });
  try {
    await sleep(1_100);
  } finally {
    stop();
    host.closeClaims();
  }
  const gaps = stamps.slice(1).map((stamp, index) => stamp - (stamps[index] as number));
  expect(gaps.length, "several self-checks ran").toBeGreaterThanOrEqual(2);
  for (const gap of gaps) {
    expect(gap, `self-check gap ${gap}ms stays under 280ms`).toBeLessThan(280);
    expect(gap, `self-check gap ${gap}ms is not a 100ms tick`).toBeGreaterThanOrEqual(180);
  }
}, 8_000);
