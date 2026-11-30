// R37 rework: same-Goal kill vs a hung guard (R37-01); sync-throwing recovery probes
// exit through the formal host loop (R37-02); reclaimed stop_worker skips the generic
// stream pre-read (R37-03); tool callbacks and 1s scans stay on one Goal (R37-04);
// the real src/main.ts exits 78 on the first startup failure (R37-05).
import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { buildLiveHostPorts } from "../../../../src/orchestration/application/live-host-ports.js";
import { createOrchestrationHost, wireLiveHost } from "../../../../src/orchestration/application/host.js";
import { someTokens } from "../../../helpers/builders.js";
import { formalAllowedTools, flushTicks, minimalUpstreamDomain, wireTestRegistry } from "./r6-helpers.js";
import { GOAL, GOAL_B, KILL, OUTBOX, TASK } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event, type R7Store } from "./r7-store.js";

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason);
});

const dirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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

function emitterSignals() {
  const emitter = new EventEmitter();
  return {
    on(event: "SIGINT" | "SIGTERM", listener: () => void) {
      emitter.on(event, listener);
    },
    off(event: "SIGINT" | "SIGTERM", listener: () => void) {
      emitter.off(event, listener);
    },
    once(event: "SIGINT" | "SIGTERM", listener: () => void) {
      emitter.once(event, listener);
    },
  };
}

const stopRow = {
  goal_id: GOAL,
  goalId: GOAL,
  kind: "stop_worker",
  attempts: 1,
  outbox_id: OUTBOX,
  claim_token: "tok-r37",
  task_id: TASK,
};

function event(goalSeq: number, type: string, payload: Record<string, unknown> = {}): R7Event {
  return {
    goal_seq: goalSeq,
    type,
    id: r7EventId(goalSeq),
    causation_id: goalSeq === 1 ? null : r7EventId(goalSeq - 1),
    payload,
  };
}

function received(objective: string): R7Event {
  return event(1, "goal.received", {
    objective,
    tenant_id: "tenant-r37",
    budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
    limits_snapshot: { turn_timeout_ms: 120_000, turn_token_reserve: 60_000, guard_delivery_max: 1_000, guard_causation_depth_max: 10_000 },
  });
}

function guardLevels(events: readonly R7Event[]): string[] {
  return events.filter((row) => row.type === "guard.escalated").map((row) => {
    const payload = row.payload;
    return typeof payload === "object" && payload !== null && typeof (payload as { level?: unknown }).level === "string"
      ? (payload as { level: string }).level
      : "";
  });
}

function killMachine(detector: () => { level: string } | null) {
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
          ],
        };
      }
      return { state, effects: [] };
    },
    projection(state: unknown) {
      const row = typeof state === "object" && state !== null ? state as { phase?: string; stop_reason?: string } : {};
      if (row.phase === "stopped") return { state: "stopped", stop_reason: row.stop_reason ?? "kill_switch", needs_turn: false };
      return { state: "working", needs_turn: false };
    },
    emergencyStop() { return []; },
    detectRunaway() {
      const hit = detector();
      if (hit === null) return null;
      return { detector: "no_progress", level: hit.level, observed: 1, threshold: 1, task_id: null, turn_id: null };
    },
  };
}

function livePorts(store: unknown, machine: unknown, extra: Record<string, unknown> = {}) {
  const registry = wireTestRegistry();
  return buildLiveHostPorts(
    {
      store,
      executors: { get: (kind: string) => registry.create(kind).port },
      faults: { hit() {}, async pause() {} },
      machine,
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p37", system: "s", user: "u" }; } },
      holder: "host-r37",
      timeScale: 0.05,
      ...extra,
    } as never,
    { wake: () => undefined, unsubs: [] },
  );
}

it("R37-01 operator.kill in batch 2 commits goal.stopped while this Goal's guard read stays hung", async () => {
  const events: R7Event[] = [received("same goal")];
  for (let seq = 2; seq <= 200; seq += 1) events.push(event(seq, "worker.output", { task_id: TASK }));
  events.push(event(201, "operator.kill", { kill_id: KILL }));
  const store = r7Store({ events, cursor: 0 });
  let releaseHung: () => void = () => undefined;
  const hung = new Promise<void>((resolve) => { releaseHung = resolve; });
  let signalLess = 0;
  const routed = {
    ...store,
    readEvents(goal: string, afterSeq = 0, limit = 500, signal?: AbortSignal) {
      if (signal == null) {
        signalLess += 1;
        if (signalLess === 1) return hung.then(() => store.readEvents(goal, afterSeq, limit));
      }
      return store.readEvents(goal, afterSeq, limit);
    },
  };
  const ports = livePorts(routed, killMachine(() => ({ level: "stop" })));
  ports.renewLease(GOAL);
  await flushTicks(8);
  const epoch = ports.heldLeaseEpoch(GOAL);
  expect(epoch, "the goal is leased").toBe(1);
  const kill = ports.advance(GOAL, epoch, KILL);
  const raced = await Promise.race([
    Promise.resolve(kill).then(() => "done" as const, () => "failed" as const),
    sleep(1_500).then(() => "hung" as const),
  ]);
  const stopped = store.state.events.filter((row) => row.type === "goal.stopped");
  try {
    expect(raced, "the kill advance finishes while this Goal's guard read stays hung").toBe("done");
    expect(stopped, "batch 2 commits goal.stopped").toHaveLength(1);
    expect((stopped[0]?.payload as { reason?: string } | undefined)?.reason).toBe("kill_switch");
  } finally {
    releaseHung();
    await Promise.race([Promise.resolve(kill).then(() => undefined, () => undefined), sleep(400)]);
    await flushTicks(4);
  }
  expect(guardLevels(store.state.events), "a late guard read appends nothing after the kill").toEqual([]);
}, 15_000);

it("R37-01 a guard read already in flight cannot block the same Goal's kill or append after it", async () => {
  const events: R7Event[] = [received("inflight guard")];
  for (let seq = 2; seq <= 200; seq += 1) events.push(event(seq, "worker.output", { task_id: TASK }));
  const store = r7Store({ events, cursor: 0 });
  let mode: "off" | "stop" = "off";
  let hangNext = false;
  let releaseHung: () => void = () => undefined;
  const hung = new Promise<void>((resolve) => { releaseHung = resolve; });
  let hungStarted = false;
  const routed = {
    ...store,
    readEvents(goal: string, afterSeq = 0, limit = 500, signal?: AbortSignal) {
      if (hangNext && signal == null) {
        hangNext = false;
        hungStarted = true;
        return hung.then(() => store.readEvents(goal, afterSeq, limit));
      }
      return store.readEvents(goal, afterSeq, limit);
    },
  };
  const ports = livePorts(routed, killMachine(() => (mode === "stop" ? { level: "stop" } : null)));
  ports.renewLease(GOAL);
  await flushTicks(8);
  await ports.advanceGoal(GOAL);
  await ports.waitAdvances?.();
  expect(store.state.cursor, "batch 1 commits before the kill").toBe(200);
  await store.withGoalTx(GOAL, { holder: "host-r37", epoch: ports.heldLeaseEpoch(GOAL) }, async (tx: { appendEvents: (rows: readonly Record<string, unknown>[]) => Promise<unknown> }) => {
    await tx.appendEvents([{
      type: "operator.kill",
      v: 1,
      actor: "operator",
      idem_key: `operator.kill:${KILL}`,
      causation_id: r7EventId(200),
      payload: { kill_id: KILL },
    }]);
  });
  expect(store.state.events.at(-1)?.type, "operator.kill lands after batch 1").toBe("operator.kill");
  expect(store.state.cursor, "the kill is not folded yet").toBe(200);
  mode = "stop";
  hangNext = true;
  const scan = ports.detectRunaway?.("second");
  await flushTicks(4);
  expect(hungStarted, "the guard read is already in flight").toBe(true);
  const epoch = ports.heldLeaseEpoch(GOAL);
  const kill = ports.advance(GOAL, epoch, KILL);
  const raced = await Promise.race([
    Promise.resolve(kill).then(() => "done" as const, () => "failed" as const),
    sleep(1_500).then(() => "hung" as const),
  ]);
  const stopped = store.state.events.filter((row) => row.type === "goal.stopped");
  try {
    expect(raced, "kill does not wait on the in-flight guard read").toBe("done");
    expect(stopped, "goal.stopped is committed").toHaveLength(1);
    expect((stopped[0]?.payload as { reason?: string } | undefined)?.reason).toBe("kill_switch");
  } finally {
    releaseHung();
    await Promise.race([
      Promise.resolve(scan).then(() => undefined, () => undefined),
      Promise.resolve(kill).then(() => undefined, () => undefined),
      sleep(400),
    ]);
    await flushTicks(6);
  }
  expect(guardLevels(store.state.events), "the late guard read appends nothing after kill").toEqual([]);
}, 15_000);

function stopLaneHost(store: unknown, nowMs: () => number) {
  const registry = wireTestRegistry();
  const hooks = { wake: () => {}, unsubs: [] as Array<() => void> };
  const logs: string[] = [];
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
      contextBuilder: { build() { return { prompt_version: "p37", system: "s", user: "u" }; } },
      holder: "host-r37",
      timeScale: 0.05,
      maxWorkers: 2,
      nowMs,
      onExecutorError(line: string) { logs.push(line); },
      executorLogger: {
        info() {},
        warn() {},
        error(line: string) { logs.push(line); },
      },
    } as never,
    hooks,
  );
  const host = createOrchestrationHost(ports);
  hooks.wake = () => host.doorbell();
  return { host, logs };
}

async function serveStopLane(
  claimCommands: (input: { kinds: readonly string[]; limit: number; signal?: AbortSignal }) => unknown,
  now: { value: number },
) {
  const seen: string[] = [];
  let ordinaryHung = 0;
  const store = {
    claimCommands(input: { kinds: readonly string[]; limit: number; signal?: AbortSignal }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      if (input.limit === 1 && ordinaryHung >= 4) return claimCommands(input);
      ordinaryHung += 1;
      return new Promise(() => undefined);
    },
    completeCommand(_outbox: string, token: string) {
      seen.push(`complete:${token}`);
      return Promise.resolve({ ok: true });
    },
    failCommand() { return Promise.resolve({ ok: true }); },
    async releaseLease() { return true; },
    async dispose() {},
    listGoalsToAdvance() { return []; },
  };
  const hosted = stopLaneHost(store, () => now.value);
  const host = hosted.host;
  const merged = () => [...seen, ...hosted.logs];
  let stopTicks: (() => void) | undefined;
  const { serveUntilSignal } = await import("../../../../src/orchestration/application/host.js");
  const exit = serveUntilSignal({
    nodeEnv: "test",
    host,
    signals: emitterSignals(),
    schedule(tick) {
      const handle = globalThis.setInterval(() => tick(now.value), 20);
      stopTicks = () => { globalThis.clearInterval(handle); };
      return stopTicks;
    },
  });
  let code: number | "pending" = "pending";
  void exit.then((value) => { code = value; });
  return {
    lines: merged,
    ordinaryHung: () => ordinaryHung,
    code: () => code,
    doorbell() { host.doorbell(); },
    async stop() {
      stopTicks?.();
      host.closeClaims();
      await Promise.race([exit, sleep(300)]);
    },
  };
}

async function driveUntil(lane: Awaited<ReturnType<typeof serveStopLane>>, pred: () => boolean, budgetMs: number) {
  const started = Date.now();
  while (!pred() && Date.now() - started < budgetMs) {
    lane.doorbell();
    await sleep(20);
  }
}

it("R37-02 sync-throwing recovery probes exit the formal host once the budget is exhausted", async () => {
  const now = { value: 1_000_000 };
  const lane = await serveStopLane(() => {
    throw Object.assign(new Error("connection refused"), { code: "StoreUnavailable" });
  }, now);
  try {
    await driveUntil(lane, () => lane.ordinaryHung() >= 4, 3_000);
    expect(lane.ordinaryHung(), "four ordinary stop claims are hung").toBe(4);
    const started = Date.now();
    while (lane.code() === "pending" && Date.now() - started < 8_000) {
      now.value += 2_000;
      lane.doorbell();
      await sleep(30);
    }
    expect(lane.lines().some((line) => line.includes("stop_lane.unrecoverable")), "sync throws exhaust the shutdown budget").toBe(true);
    expect(lane.code(), "the host enters controlled shutdown").toBe(1);
    expect(lane.ordinaryHung(), "hung ordinary claims keep their own slots").toBe(4);
  } finally {
    await lane.stop();
  }
}, 15_000);

it("R37-02 a valid stop claim inside the sync-throw budget still executes", async () => {
  const now = { value: 1_000_000 };
  let probes = 0;
  const lane = await serveStopLane(() => {
    probes += 1;
    if (probes === 1) throw Object.assign(new Error("connection refused"), { code: "StoreUnavailable" });
    return [stopRow];
  }, now);
  try {
    await driveUntil(lane, () => lane.ordinaryHung() >= 4, 3_000);
    expect(lane.ordinaryHung(), "four ordinary stop claims are hung").toBe(4);
    const started = Date.now();
    while (!lane.lines().some((line) => line === "complete:tok-r37") && lane.code() === "pending" && Date.now() - started < 4_000) {
      now.value += 2_000;
      lane.doorbell();
      await sleep(30);
    }
    expect(lane.lines(), "the stop executes").toContain("complete:tok-r37");
    expect(lane.lines().some((line) => line.includes("stop_lane.unrecoverable")), "one throw stays inside the budget").toBe(false);
    expect(lane.code(), "the host stays up").toBe("pending");
  } finally {
    await lane.stop();
  }
}, 12_000);

it("R37-03 a reclaimed stop_worker recover runs while the generic event read stays hung", async () => {
  const store = r7Store({
    events: [received("stop reclaim")],
    claims: [[{
      goal_id: GOAL,
      goalId: GOAL,
      kind: "stop_worker",
      attempts: 2,
      outbox_id: OUTBOX,
      claim_token: "tok-stop",
      task_id: TASK,
    }]],
    // R38-05: the stop executor reads the task context before deciding, so the bounded
    // `getTaskContext` path must still finish inside M5 even with the event stream hung.
    tasks: [{ task_id: TASK, role: "worker", state: "running" }],
  });
  let releaseRead: () => void = () => undefined;
  const hungRead = new Promise<void>((resolve) => { releaseRead = resolve; });
  const routed = {
    ...store,
    readEvents() {
      return hungRead.then(() => []);
    },
  };
  let recoverCalls = 0;
  let retryError: unknown;
  const stopExecutor = {
    kind: "stop_worker" as const,
    hard_deadline_ms: 15_000,
    async execute() { return { kind: "complete" as const, drafts: [] as unknown[] }; },
    async recover(_command: unknown, _prior: unknown, ctx: Record<string, unknown>) {
      recoverCalls += 1;
      try {
        await (ctx["getTaskContext"] as (id: string) => Promise<Record<string, unknown> | null>)(TASK);
      } catch (error) {
        // R39-01: a page that cannot be read is retryable, never a synthetic "no start" answer.
        retryError = error;
        const record = typeof error === "object" && error !== null ? error as { code?: unknown } : {};
        const code = typeof record.code === "string" ? record.code : "unknown";
        return { kind: "retry" as const, error: `recover.trace_unavailable{code: ${code}}` };
      }
      return { kind: "complete" as const, drafts: [] as unknown[] };
    },
    async cleanup() { return { confirmed_gone: true }; },
  };
  const ports = buildLiveHostPorts(
    {
      store: routed,
      executors: {
        get(kind: string) {
          if (kind === "stop_worker") return stopExecutor;
          return undefined;
        },
      },
      faults: { hit() {}, async pause() {} },
      machine: {
        rehydrate() { return {}; },
        step() { return { state: {}, effects: [] }; },
        projection() { return { state: "working", needs_turn: false }; },
        emergencyStop() { return []; },
      },
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p37", system: "s", user: "u" }; } },
      holder: "host-r37",
      maxWorkers: 2,
    } as never,
    { wake: () => undefined, unsubs: [] },
  );
  const host = createOrchestrationHost(ports);
  const started = Date.now();
  try {
    while ((recoverCalls === 0 || retryError === undefined) && Date.now() - started < 3_000) {
      host.doorbell();
      await sleep(20);
    }
    expect(Date.now() - started, "recover is inside the M5 bound").toBeLessThan(3_500);
    expect(recoverCalls, "stop recover runs without the generic pre-read").toBeGreaterThan(0);
    expect(retryError, "the incomplete task context is reported retryably").toMatchObject({
      code: "StoreUnavailable",
      retryable: true,
    });
    expect(store.calls.complete.length, "an unconfirmed stop is never completed").toBe(0);
    expect(store.calls.fail.length, "the claim is kept as a retryable, unsettled outcome").toBeGreaterThan(0);
  } finally {
    releaseRead();
    host.closeClaims();
    await Promise.race([Promise.resolve(host.shutdown()).then(() => undefined, () => undefined), sleep(400)]);
  }
}, 10_000);

function objectiveOf(events: readonly R7Event[]): string {
  const receivedRow = events.find((row) => row.type === "goal.received");
  const payload = receivedRow?.payload;
  return typeof payload === "object" && payload !== null && typeof (payload as { objective?: unknown }).objective === "string"
    ? (payload as { objective: string }).objective
    : "";
}

function pairStore(storeA: R7Store, storeB: R7Store, hangA: () => boolean, release: Promise<unknown>) {
  const pick = (goal: string): R7Store => goal === GOAL ? storeA : storeB;
  return {
    ...storeB,
    readEvents(goal: string, afterSeq = 0, limit = 500, signal?: AbortSignal) {
      if (goal === GOAL && hangA()) return release.then(() => storeA.readEvents(goal, afterSeq, limit));
      return pick(goal).readEvents(goal, afterSeq, limit, signal);
    },
    withGoalTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      return pick(goal).withGoalTx(goal, lease, run, signal);
    },
    withEmergencyTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      return pick(goal).withEmergencyTx(goal, lease, run, signal);
    },
    acquireLease(goal: string, holder: string, ttlMs?: number) {
      return pick(goal).acquireLease(goal, holder, ttlMs);
    },
    renewLease(goal: string, holder: string, epoch: number) {
      return pick(goal).renewLease(goal, holder, epoch);
    },
    releaseLease(goal: string, holder: string, epoch: number) {
      return pick(goal).releaseLease(goal, holder, epoch);
    },
    revokeLease(goal: string, holder: string, epoch: number) {
      return pick(goal).revokeLease(goal, holder, epoch);
    },
    getGoal(goal?: string) {
      return pick(goal ?? GOAL).getGoal(goal);
    },
    takeOverForKill(goal: string, killId: string, taker: string) {
      return pick(goal).takeOverForKill(goal, killId, taker);
    },
    listGoalsToAdvance() {
      return [GOAL, GOAL_B];
    },
    claimCommands() {
      return [];
    },
  };
}

function foldObjective(state: unknown, event?: R7Event): { objective: string } {
  const prior = typeof state === "object" && state !== null ? state as { objective?: string } : {};
  const fromEvent = event?.type === "goal.received" ? objectiveOf([event]) : "";
  return { ...prior, objective: fromEvent !== "" ? fromEvent : (prior.objective ?? "") };
}

function scanMachine(armed: () => boolean) {
  return {
    rehydrate(events: R7Event[]) {
      return { objective: objectiveOf(events) };
    },
    step(state: unknown, event?: R7Event) {
      return { state: foldObjective(state, event), effects: [] };
    },
    projection() {
      return { state: "working", needs_turn: false };
    },
    emergencyStop() { return []; },
    detectRunaway(state: { objective?: string }) {
      if (!armed()) return null;
      const level = state.objective === "goal-b" ? "abort" : "stop";
      return { detector: "no_progress", level, observed: 1, threshold: 1, task_id: null, turn_id: null };
    },
  };
}

function goalMachine(armed: () => boolean) {
  return {
    Goal: {
      rehydrate(events: R7Event[]) {
        return { objective: objectiveOf(events) };
      },
    },
    step(state: unknown, event?: R7Event) {
      return { state: foldObjective(state, event), effects: [] };
    },
    projection() {
      return {
        state: "classify",
        size: "small",
        outcome: null,
        stop_reason: null,
        spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
        awaiting: { phase: "classify", attempt: 1, awaiting_seq: 1 },
        needs_turn: false,
        guard_narrowed: false,
        tasks: [],
      };
    },
    emergencyStop() { return []; },
    detectRunaway(state: { objective?: string }) {
      if (!armed()) return null;
      const level = state.objective === "goal-b" ? "abort" : "stop";
      return { detector: "no_progress", level, observed: 1, threshold: 1, task_id: null, turn_id: null };
    },
    allowedTools: formalAllowedTools,
    Policy: { check() { return { allow: true, flags: [] }; } },
  };
}

it("R37-04 Goal B's periodic guard reaches abort while Goal A's guard read stays hung", async () => {
  const storeA = r7Store({ events: [received("goal-a")], cursor: 0 });
  const storeB = r7Store({ events: [received("goal-b")], cursor: 0 });
  let hangA = false;
  let releaseHung: () => void = () => undefined;
  const hung = new Promise<void>((resolve) => { releaseHung = resolve; });
  let listGoals = true;
  const routed = pairStore(storeA, storeB, () => hangA, hung);
  const store = {
    ...routed,
    listGoalsToAdvance() {
      if (!listGoals) return [];
      listGoals = false;
      return [GOAL, GOAL_B];
    },
  };
  let armed = false;
  const ports = livePorts(store, scanMachine(() => armed), { timeScale: undefined });
  const host = createOrchestrationHost(ports);
  try {
    await host.tick(1_000_000);
    await flushTicks(8);
    expect(storeA.state.cursor, "goal A is folded before the scan").toBeGreaterThan(0);
    expect(storeB.state.cursor, "goal B is folded before the scan").toBeGreaterThan(0);
    armed = true;
    hangA = true;
    const scan = host.tick(1_001_000);
    const started = Date.now();
    let levels: string[] = [];
    while (!levels.includes("abort") && Date.now() - started < 1_500) {
      levels = guardLevels(storeB.state.events);
      await sleep(20);
    }
    expect(levels, "goal B aborts without waiting for goal A's read").toContain("abort");
    expect(Date.now() - started, "goal B's scan finishes promptly").toBeLessThan(1_500);
    void scan;
  } finally {
    releaseHung();
    host.closeClaims();
    await Promise.race([Promise.resolve(host.shutdown()).then(() => undefined, () => undefined), sleep(400)]);
  }
}, 15_000);

it("R37-04 Goal B's tool callback reaches abort while Goal A's guard read stays hung", async () => {
  const storeA = r7Store({ events: [received("goal-a"), event(2, "policy.allowed", { decision_event_id: r7EventId(1), tool: "classify", flags: [] })], cursor: 0 });
  const storeB = r7Store({ events: [received("goal-b"), event(2, "policy.allowed", { decision_event_id: r7EventId(1), tool: "classify", flags: [] })], cursor: 0 });
  let hangA = false;
  let releaseHung: () => void = () => undefined;
  const hung = new Promise<void>((resolve) => { releaseHung = resolve; });
  const store = pairStore(storeA, storeB, () => hangA, hung);
  const entered: string[] = [];
  let releaseTool: () => void = () => undefined;
  const toolGate = new Promise<void>((resolve) => { releaseTool = resolve; });
  const idleTool = Promise.resolve();
  let toolCall: Promise<unknown> = idleTool;
  let releaseGoalA: () => void = () => undefined;
  const goalAGate = new Promise<void>((resolve) => { releaseGoalA = resolve; });
  let armed = false;
  const domain = {
    ...minimalUpstreamDomain({ create: () => store }),
    ...goalMachine(() => armed),
    detectRunaway(state: { objective?: string }) {
      return goalMachine(() => armed).detectRunaway(state);
    },
    projection() {
      return {
        state: "classify",
        size: "small",
        outcome: null,
        stop_reason: null,
        spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
        awaiting: { phase: "classify", attempt: 1, awaiting_seq: 2 },
        needs_turn: true,
        guard_narrowed: false,
        tasks: [],
      };
    },
    ContextBuilder: {
      build() {
        return { prompt_version: "p37", system: "s", user: "u" };
      },
    },
    AgentRuntime: {
      async runTurn(request: { goal_id?: string; onEvent?: (event: unknown) => Promise<void> }) {
        const goalId = request.goal_id ?? "";
        entered.push(goalId);
        if (goalId !== GOAL_B) {
          await goalAGate;
          return {
            kind: "failed",
            failure: "llm_unavailable",
            detail: "retries_exhausted",
            invalid_args_preview: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        }
        await toolGate;
        toolCall = Promise.resolve(request.onEvent?.({ kind: "tool_called", step: 1, tool: "get_goal", preview: "p" }));
        await toolCall;
        return {
          kind: "failed",
          failure: "llm_unavailable",
          detail: "retries_exhausted",
          invalid_args_preview: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        };
      },
    },
  };
  const wired = wireLiveHost({
    domain,
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r37",
    maxWorkers: 2,
    schedulerConcurrency: 4,
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  const host = wired.host;
  try {
    const readyAt = Date.now();
    while (!(entered.includes(GOAL) && entered.includes(GOAL_B)) && Date.now() - readyAt < 3_000) {
      host.doorbell();
      await flushTicks(4);
      await sleep(20);
    }
    expect(entered, "both goals enter a turn before the guard is armed").toEqual(expect.arrayContaining([GOAL, GOAL_B]));
    armed = true;
    hangA = true;
    releaseTool();
    const linkedAt = Date.now();
    while (toolCall === idleTool && Date.now() - linkedAt < 1_000) await sleep(10);
    expect(toolCall, "the live tool callback replaced the idle promise").not.toBe(idleTool);
    const raced = await Promise.race([
      toolCall.then(() => "done" as const, () => "failed" as const),
      sleep(1_500).then(() => "hung" as const),
    ]);
    const started = Date.now();
    let levels = guardLevels(storeB.state.events);
    while (!levels.includes("abort") && Date.now() - started < 400) {
      levels = guardLevels(storeB.state.events);
      await sleep(20);
    }
    expect(raced, "goal B's tool callback finishes while goal A's read stays hung").toBe("done");
    expect(levels, "goal B records abort").toContain("abort");
  } finally {
    releaseHung();
    releaseGoalA();
    releaseTool();
    await Promise.race([toolCall.then(() => undefined, () => undefined), sleep(400)]);
    await Promise.race([Promise.resolve(host.shutdown()).then(() => undefined, () => undefined), sleep(400)]);
  }
}, 20_000);

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const HOOK = fileURLToPath(new URL("./r37-main-hook.mjs", import.meta.url));

function hostEnv(extra: Record<string, string | undefined>): { env: Record<string, string | undefined>; dbPassword: string } {
  const tokens = someTokens("r37main");
  const databaseUrl = `postgres://app:${tokens.dbPassword}@127.0.0.1:1/cimedic`;
  return {
    dbPassword: tokens.dbPassword,
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: "/tmp",
      TMPDIR: process.env["TMPDIR"] ?? tmpdir(),
      DATABASE_URL: databaseUrl,
      CIMEDIC_LLM_PROVIDER: "scripted",
      CIMEDIC_TOKEN_VIEWER: tokens.viewer,
      CIMEDIC_TOKEN_OPERATOR: tokens.operator,
      CIMEDIC_TOKEN_ADMIN: tokens.admin,
      NODE_ENV: "test",
      ...extra,
    },
  };
}

interface MainRun {
  status: number | null;
  stderr: string;
  lines: Array<Record<string, unknown>>;
  dbPassword: string;
}

async function runMain(fault: string): Promise<MainRun> {
  const dir = mkdtempSync(join(tmpdir(), "c4-r37-"));
  dirs.push(dir);
  const logFile = join(dir, "world.jsonl");
  const harness = join(dir, "harness.json");
  writeFileSync(harness, JSON.stringify({ runtime_kind: "fake" }));
  const { env, dbPassword } = hostEnv({
    R37_FAULT: fault,
    R7_WORLD_LOG: logFile,
    NODE_TEST_HARNESS_FILE: harness,
  });
  const child = spawn(process.execPath, ["--experimental-strip-types", "--import", HOOK, "src/main.ts"], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let err = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => { err += chunk; });
  const status = await Promise.race([
    new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code))),
    sleep(8_000).then(() => {
      child.kill("SIGKILL");
      return null;
    }),
  ]);
  const lines = existsSync(logFile)
    ? readFileSync(logFile, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];
  return { status, stderr: err, lines, dbPassword };
}

function assertStartupExit(run: MainRun, disposeCalls: string[]): void {
  expect(run.status, run.stderr.slice(0, 500)).toBe(78);
  expect(run.stderr, "stderr redacts the database url").not.toContain(run.dbPassword);
  expect(run.stderr, "stderr redacts the absolute marker").not.toContain("/tmp/r37-secret-marker");
  expect(run.stderr.length, "a redacted failure line is written").toBeGreaterThan(0);
  expect(run.lines.some((line) => line["call"] === "store.claimCommands"), "startup failure claims nothing").toBe(false);
  for (const call of disposeCalls) {
    expect(run.lines.some((line) => line["call"] === call), call).toBe(true);
  }
}

it("R37-05 a prompt rejection while runtime start hangs exits 78 from src/main.ts", async () => {
  const run = await runMain("prompt");
  assertStartupExit(run, ["store.dispose", "runtime.dispose"]);
}, 20_000);

it("R37-05 a rejected subscription while the next subscribe hangs exits 78 from src/main.ts", async () => {
  const run = await runMain("subscribe");
  assertStartupExit(run, ["store.dispose"]);
}, 20_000);

it("R37-05 an invalid later executor disposes the earlier one and exits 78 from src/main.ts", async () => {
  const run = await runMain("executor");
  assertStartupExit(run, ["store.dispose", "executor.dispose"]);
  expect(run.lines.some((line) => line["call"] === "executor.dispose" && line["kind"] === "start_worker")).toBe(true);
}, 20_000);
