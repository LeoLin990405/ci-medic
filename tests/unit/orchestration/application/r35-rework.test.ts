// R35 rework: persistent shutdown signals (R35-01); stop-claim slots follow the
// in-flight request (R35-02); allowedTools sees the full fold (R35-03); doorbells
// wait for startup (R35-04); each committed batch runs the runaway guard (R35-05).
import { formalAllowedTools, formalDetectRunaway, flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { advanceView } from "../../../../src/orchestration/application/advance-view.js";
import { buildLiveHostPorts } from "../../../../src/orchestration/application/live-host-ports.js";
import { createOrchestrationHost, serveUntilSignal, wireLiveHost } from "../../../../src/orchestration/application/host.js";
import { prepareTurn } from "../../../../src/orchestration/application/turn.js";
import { GOAL, TASK } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event } from "./r7-store.js";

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

function drainingHost() {
  let releases = 0;
  return {
    releases: () => releases,
    host: {
      closeClaims() {},
      tick() {},
      bindControlledShutdown(notify: () => void) {
        notify();
      },
      shutdown() {
        releases += 1;
        return new Promise(() => undefined);
      },
    },
  };
}

function emitterSignals() {
  const emitter = new EventEmitter();
  return {
    emitter,
    signals: {
      on(event: "SIGINT" | "SIGTERM", listener: () => void) {
        emitter.on(event, listener);
      },
      off(event: "SIGINT" | "SIGTERM", listener: () => void) {
        emitter.off(event, listener);
      },
      once(event: "SIGINT" | "SIGTERM", listener: () => void) {
        emitter.once(event, listener);
      },
    },
    fire(event: "SIGINT" | "SIGTERM") {
      emitter.emit(event);
    },
  };
}

async function secondSignalExits130(first: "SIGINT" | "SIGTERM", second: "SIGINT" | "SIGTERM") {
  const hub = emitterSignals();
  const drain = drainingHost();
  const exit = serveUntilSignal({
    nodeEnv: "test",
    host: drain.host as never,
    signals: hub.signals,
  });
  let code: number | "pending" = "pending";
  void exit.then((value) => {
    code = value;
  });
  hub.fire(first);
  await sleep(20);
  expect(hub.emitter.listenerCount(first), "the first signal does not consume the listener").toBe(1);
  expect(code, "the first signal joins the drain").toBe("pending");
  expect(drain.releases(), "internal shutdown releases the lease once").toBe(1);
  const signaledAt = Date.now();
  hub.fire(second);
  const deadline = Date.now() + 500;
  while (code === "pending" && Date.now() < deadline) await sleep(10);
  expect(Date.now() - signaledAt, "the second signal exits within 500ms").toBeLessThan(500);
  expect(code, "the second signal exits 130").toBe(130);
  expect(drain.releases(), "the second signal does not release the lease again").toBeLessThanOrEqual(1);
}

it("R35-01 an EventEmitter keeps both signals until the second delivery exits 130", async () => {
  await secondSignalExits130("SIGTERM", "SIGTERM");
  await secondSignalExits130("SIGINT", "SIGINT");
  await secondSignalExits130("SIGTERM", "SIGINT");
  await secondSignalExits130("SIGINT", "SIGTERM");
});

async function childExits130(signal: "SIGINT" | "SIGTERM") {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", join("tests", "unit", "orchestration", "application", "r35-signal-child.ts"), signal],
    { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`child did not arm: ${stdout} ${stderr}`)), 8_000);
    child.stdout?.on("data", () => {
      if (stdout.includes("ready")) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  await ready;
  child.kill(signal);
  await sleep(40);
  const signaledAt = Date.now();
  child.kill(signal);
  const outcome = await Promise.race([
    once(child, "exit"),
    sleep(500).then(() => "alive" as const),
  ]);
  const elapsed = Date.now() - signaledAt;
  if (outcome === "alive") {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
  const detail = `signal=${signal} elapsed=${elapsed} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)} outcome=${JSON.stringify(outcome)}`;
  expect(outcome, detail).not.toBe("alive");
  expect(elapsed, detail).toBeLessThan(500);
  expect(outcome[0], detail).toBe(130);
  const payload = JSON.parse(stdout.trim().split("\n").filter((line) => line.startsWith("{"))[0] ?? "{}") as { code?: number; releases?: number };
  expect(payload.code, detail).toBe(130);
  expect(payload.releases, detail).toBeLessThanOrEqual(1);
}

it("R35-01 a real child exits 130 on a second SIGTERM and a second SIGINT", async () => {
  await childExits130("SIGTERM");
  await childExits130("SIGINT");
}, 20_000);

function stopLaneHost(store: unknown, timeScale: number, extra: Record<string, unknown> = {}) {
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
      contextBuilder: { build() { return { prompt_version: "p35", system: "s", user: "u" }; } },
      holder: "host-r35",
      timeScale,
      maxWorkers: 2,
      ...extra,
    } as never,
    hooks,
  );
  const host = createOrchestrationHost(ports);
  hooks.wake = () => host.doorbell();
  return { host };
}

it("R35-02 empty recovery probes do not free hung ordinary stop claims", async () => {
  const logs: string[] = [];
  let now = 1_000_000;
  let ordinaryHung = 0;
  let maxHung = 0;
  const store = {
    claimCommands(input: { kinds: readonly string[]; limit: number }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      if (input.limit === 1 && ordinaryHung >= 4) return Promise.resolve([]);
      ordinaryHung += 1;
      maxHung = Math.max(maxHung, ordinaryHung);
      return new Promise(() => undefined);
    },
    completeCommand() { return Promise.resolve({ ok: true }); },
    failCommand() { return Promise.resolve({ ok: true }); },
    async releaseLease() { return true; },
    async dispose() {},
    listGoalsToAdvance() { return []; },
  };
  const { host } = stopLaneHost(store, 0.05, {
    nowMs: () => now,
    executorLogger: {
      info() {},
      warn() {},
      error(line: string) { logs.push(line); },
    },
  });
  let stopTicks: (() => void) | undefined;
  const exit = serveUntilSignal({
    nodeEnv: "test",
    host,
    signals: emitterSignals().signals,
    schedule(tick) {
      const handle = globalThis.setInterval(() => tick(now), 20);
      stopTicks = () => { globalThis.clearInterval(handle); };
      return stopTicks;
    },
  });
  let code: number | "pending" = "pending";
  void exit.then((value) => { code = value; });
  try {
    host.doorbell();
    const armed = Date.now();
    while (ordinaryHung < 4 && Date.now() - armed < 3_000) await sleep(20);
    expect(ordinaryHung, "four ordinary stop claims are hung").toBe(4);
    const started = Date.now();
    while (code === "pending" && Date.now() - started < 8_000) {
      now += 2_000;
      host.doorbell();
      await sleep(30);
    }
    expect(maxHung, "ordinary plus recovery unsettled stop claims stay within 6").toBeLessThanOrEqual(6);
    expect(logs.some((line) => line.includes("stop_lane.unrecoverable")), "the wedged lane shuts down").toBe(true);
    expect(code, "the host enters controlled shutdown").toBe(1);
  } finally {
    stopTicks?.();
    host.closeClaims();
  }
}, 15_000);

const RECEIVED = {
  goal_seq: 1,
  type: "goal.received",
  id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  causation_id: null,
  payload: {
    tenant_id: "tenant-r35",
    objective: "recover the small goal",
    budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
    limits_snapshot: { turn_timeout_ms: 800, turn_token_reserve: 60_000 },
  },
};

function foldOf(size: "small" | "large" | "narrowed") {
  if (size === "narrowed") {
    return { phase: "recover", mode: "narrowed", size: "small", retried: false, tasks: [{ id: TASK, status: "failed" }], current: { task_id: TASK }, retries: 0 };
  }
  return { phase: "recover", size, retried: false, tasks: [{ id: TASK, status: "failed" }], current: { task_id: TASK }, retries: size === "large" ? 2 : 0 };
}

function projectionOf(state: { mode?: string }) {
  return {
    state: "recover",
    needs_turn: true,
    awaiting: { phase: "recover", attempt: 1, awaiting_seq: 1 },
    spent: { tokens: 0, agent_turns: 0 },
    guard_narrowed: state.mode === "narrowed",
  };
}

function allowedFrom(state: unknown): string[] {
  const record = typeof state === "object" && state !== null ? state as { phase?: string; size?: string; retried?: boolean; mode?: string } : {};
  if (record.mode === "narrowed") return ["finish"];
  if (record.phase === "recover" && record.size === "small" && record.retried !== true) return ["retry", "stop"];
  if (record.phase === "recover" && record.size === "large") return ["retry", "replan", "stop"];
  return ["stop"];
}

function persistedDouble(size: "small" | "large" | "narrowed", advance = false) {
  const initial = foldOf(size === "narrowed" ? "narrowed" : size);
  const events = [RECEIVED];
  let reads = 0;
  return {
    async read() {
      reads += 1;
      const stepped = advance && reads > 1;
      return {
        cursor: 1,
        state: initial,
        row: { kill_requested: false },
        events: stepped
          ? [...events, { goal_seq: 2, type: "task.failed", id: "e_01ARZ3NDEKTSV4RRFFQ69G5FBV", causation_id: RECEIVED.id, payload: { task_id: TASK } }]
          : events,
        open_turn_id: null,
      };
    },
    async noteDeliveries() {},
    rehydrate() { return initial; },
    step(state: { phase?: string; size?: string }, event: { type?: string }) {
      if (event.type === "task.failed") {
        return { state: { ...state, phase: "recover", size: "small", retried: false }, effects: [] };
      }
      return { state, effects: [] };
    },
    projection: projectionOf,
    view(input: { projection: unknown; events: readonly { goal_seq: number; type: string }[]; row: Record<string, unknown>; cursor: number }) {
      return advanceView({
        goalId: GOAL,
        projection: input.projection,
        events: input.events as never,
        killRequested: input.row["kill_requested"] === true,
        cursor: input.cursor,
        lastSeq: Math.max(input.cursor, ...input.events.map((event) => event.goal_seq)),
        row: input.row,
      });
    },
  };
}

async function recoverTurn(size: "small" | "large" | "narrowed", advance = false) {
  const state = foldOf(size);
  const view = advanceView({
    goalId: GOAL,
    projection: projectionOf(state),
    events: [RECEIVED] as never,
    killRequested: false,
    cursor: 1,
    lastSeq: 1,
    row: {},
  });
  const built: string[][] = [];
  const requests: string[][] = [];
  const started = await prepareTurn({
    view,
    newTurnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FDV",
    allowedTools: allowedFrom,
    persisted: persistedDouble(size, advance) as never,
    store: {
      async withGoalTx(_goalId: string, run: (tx: { append: () => unknown }) => unknown) {
        await Promise.resolve();
        return run({
          append() { return { goal_seq: 3, type: "agent.turn.started" }; },
          getCursor() { return 1; },
          readGoal() { return { kill_requested: false }; },
          writeProjection() {},
          writeCursor() {},
        });
      },
    },
    builder: {
      build(input: { allowed_tools?: readonly string[] }) {
        built.push([...(input.allowed_tools ?? [])]);
        return { prompt_version: "p35", allowed_tools: ["retry", "replan", "stop", "finish", "classify"], system: "s", user: "u" };
      },
    },
    runtime: {
      runTurn(request: { allowed_tools?: readonly string[] }) {
        requests.push([...(request.allowed_tools ?? [])]);
      },
    },
  });
  return { started, built, requests };
}

it("R35-03 small, large, and narrowed recovers use the folded state", async () => {
  const small = await recoverTurn("small");
  expect(small.started.started, "a small recover starts").toBe(true);
  expect(small.requests, "runTurn receives retry and stop").toEqual([["retry", "stop"]]);
  expect(small.requests.flat().filter((tool) => tool === "replan"), "replan is absent").toEqual([]);
  const large = await recoverTurn("large");
  expect(large.started.started, "a large recover starts").toBe(true);
  expect(large.requests[0], "a large recover keeps replan").toEqual(["retry", "replan", "stop"]);
  const narrowed = await recoverTurn("narrowed");
  expect(narrowed.started.started, "a narrowed recover starts").toBe(true);
  expect(narrowed.built[0], "the builder sees the narrowed fold").toEqual(["finish"]);
  expect(narrowed.requests[0], "runTurn keeps the narrowed tool").toEqual(["finish"]);
});

it("R35-03 an in-lock advance carries the effective tools into the rebuild", async () => {
  const turned = await recoverTurn("large", true);
  expect(turned.started.started, "the rebuild still starts the turn").toBe(true);
  expect(turned.built.at(-1), "the rebuild uses the in-lock small set").toEqual(["retry", "stop"]);
  expect(turned.requests, "runTurn receives the carried small set").toEqual([["retry", "stop"]]);
  expect(turned.requests.flat().filter((tool) => tool === "replan"), "replan is not rebuilt in").toEqual([]);
});

class PromptBuilder {
  constructor(_deps: unknown) {}
  build() {
    return { prompt_version: "p35", system: "s", user: "u" };
  }
}

function startupStore(subscribe: (channel: string, onSignal: () => void) => unknown) {
  let claims = 0;
  let completes = 0;
  let issued = false;
  const store = {
    start() {},
    claimCommands(input: { kinds: readonly string[] }) {
      claims += 1;
      if (issued || input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      issued = true;
      return Promise.resolve([{
        goal_id: GOAL,
        goalId: GOAL,
        kind: "stop_worker",
        attempts: 1,
        outbox_id: "o_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        claim_token: "tok-r35",
        task_id: TASK,
      }]);
    },
    completeCommand() {
      completes += 1;
      return { ok: true };
    },
    failCommand() { return { ok: true }; },
    withGoalTx(_goalId: string, _lease: unknown, run: (tx: unknown) => unknown) { return run({}); },
    withEmergencyTx(_goalId: string, run: (tx: unknown) => unknown) { return run({}); },
    subscribe,
    recordHeartbeat() {},
    listKillPending() { return []; },
    takeOverForKill() {},
    resumeKill() {},
    listIncompleteKills() { return []; },
    listGoalsToAdvance() { return []; },
  };
  return { store, claims: () => claims, completes: () => completes };
}

function startupDomain(store: unknown, prompts: { load: () => Promise<unknown> }) {
  return {
    EventStoreFactory: { create: () => store },
    Goal: { rehydrate: () => ({}) },
    step: () => ({ state: {}, effects: [] }),
    projection: () => ({ state: "working", needs_turn: false }),
    detectRunaway: formalDetectRunaway,
    allowedTools: formalAllowedTools,
    emergencyStop: () => [],
    check: () => ({ allow: true }),
    AgentRuntime: { async runTurn() { return {}; } },
    ContextBuilder: PromptBuilder,
    createStoreGoalView: () => ({ goal_id: GOAL }),
    createPromptStore: () => prompts,
  };
}

it("R35-04 a doorbell during a failing prompt check does not claim or complete", async () => {
  const listeners: Array<() => void> = [];
  const unsubscribed: string[] = [];
  let rejectLoad: (error: Error) => void = () => undefined;
  const load = new Promise((_resolve, reject) => {
    rejectLoad = reject;
  });
  const { store, claims, completes } = startupStore((channel, onSignal) => {
    listeners.push(onSignal);
    return Promise.resolve(() => { unsubscribed.push(channel); });
  });
  const wired = wireLiveHost({
    domain: startupDomain(store, { load: () => load }),
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r35",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await flushTicks(2);
  expect(listeners, "both doorbells are registered before the prompt check settles").toHaveLength(2);
  for (const fire of listeners) fire();
  await sleep(50);
  rejectLoad(Object.assign(new Error("prompt rejected"), { exitCode: 78 }));
  await expect(wired.started).rejects.toMatchObject({ exitCode: 78 });
  expect(claims(), "a startup doorbell does not claim").toBe(0);
  expect(completes(), "a startup doorbell does not complete").toBe(0);
  expect(unsubscribed.sort(), "both subscriptions are removed").toEqual(["commands_ready", "goal_events"]);
});

it("R35-04 a rejected doorbell subscription unwinds the ones already registered", async () => {
  const unsubscribed: string[] = [];
  const { store } = startupStore((channel) => {
    if (channel === "commands_ready") return Promise.reject(new Error("subscribe failed"));
    return Promise.resolve(() => { unsubscribed.push(channel); });
  });
  const wired = wireLiveHost({
    domain: startupDomain(store, { load: () => Promise.resolve() }),
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r35",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await expect(wired.started).rejects.toThrow(/subscribe failed/);
  expect(unsubscribed, "the registered doorbell is removed").toEqual(["goal_events"]);
});

it("R35-05 the runaway guard runs after batch 1 and before batch 2", async () => {
  const order: string[] = [];
  const events: R7Event[] = [event(1, "goal.received", {
    objective: "fold two batches",
    budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
    limits_snapshot: { turn_timeout_ms: 5_000, turn_token_reserve: 60_000, guard_delivery_max: 1_000, guard_causation_depth_max: 10_000 },
  })];
  for (let seq = 2; seq <= 201; seq += 1) {
    events.push({ ...event(seq, "worker.output", { task_id: TASK }), causation_id: events[0]!.id });
  }
  const base = r7Store({ events, cursor: 0 });
  const store = {
    ...base,
    withGoalTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: { advanceCursor?: (consumer: string, cursor: number) => unknown }) => unknown, signal?: AbortSignal) {
      return base.withGoalTx(goal, lease, async (tx) => {
        const wrapped = {
          ...(tx as object),
          advanceCursor(consumer: string, cursor: number) {
            order.push(`cursor:${cursor}`);
            return (tx as { advanceCursor: (consumer: string, cursor: number) => unknown }).advanceCursor(consumer, cursor);
          },
        };
        return run(wrapped);
      }, signal);
    },
  };
  const registry = wireTestRegistry();
  const ports = buildLiveHostPorts(
    {
      store,
      executors: { get: (kind: string) => registry.create(kind).port },
      faults: { hit() {}, async pause() {} },
      machine: {
        rehydrate() { return { phase: "working" }; },
        step(state: unknown, seen: { goal_seq?: number }) {
          if (seen.goal_seq === 200) order.push("batch-1");
          if (seen.goal_seq === 201) order.push("batch-2");
          return { state, effects: [] };
        },
        projection() { return { state: "working", needs_turn: true, phase: "dispatch" }; },
        emergencyStop() { return []; },
        async detectRunaway() {
          await Promise.resolve();
          order.push("guard");
          return { detector: "repeat_tool_signature", level: "warn", observed: 1, threshold: 1, task_id: null, turn_id: null };
        },
      },
      policy: { check() { return { allow: true }; } },
      runtime: { runTurn() { order.push("turn"); return {}; } },
      contextBuilder: { build() { return { prompt_version: "p35", system: "s", user: "u", allowed_tools: ["stop"] }; } },
      holder: "host-r35",
    } as never,
    { wake: () => undefined, unsubs: [] },
  );
  await ports.advanceGoal(GOAL);
  const guardAt = order.indexOf("guard");
  const batch1 = order.indexOf("batch-1");
  const batch2 = order.indexOf("batch-2");
  const turnAt = order.indexOf("turn");
  expect(batch1, "batch 1 stepped its last event").toBeGreaterThanOrEqual(0);
  expect(guardAt, "the guard runs on the committed batch").toBeGreaterThan(batch1);
  expect(batch2, "batch 2 is a separate commit").toBeGreaterThan(guardAt);
  if (turnAt >= 0) expect(turnAt, "the turn starts after the batch-1 guard").toBeGreaterThan(guardAt);
}, 30_000);

function event(goalSeq: number, type: string, payload: Record<string, unknown> = {}): R7Event {
  return {
    goal_seq: goalSeq,
    type,
    id: r7EventId(goalSeq),
    causation_id: goalSeq === 1 ? null : r7EventId(goalSeq - 1),
    payload,
  };
}
