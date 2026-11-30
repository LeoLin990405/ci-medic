// R36 rework: recovery-probe rejections share the stop-lane budget (R36-01);
// a per-batch guard stays on the committed Goal (R36-02); the guard runs before
// a turn on a single batch and the final batch (R36-03); startup rejections are
// handled at creation and every subscription is removed (R36-04); formal assembly
// refuses a missing detectRunaway or allowedTools port (R36-05).
import { EventEmitter } from "node:events";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { advanceView } from "../../../../src/orchestration/application/advance-view.js";
import { buildLiveHostPorts } from "../../../../src/orchestration/application/live-host-ports.js";
import { createOrchestrationHost, serveUntilSignal, wireLiveHost } from "../../../../src/orchestration/application/host.js";
import { prepareTurn } from "../../../../src/orchestration/application/turn.js";
import { flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { GOAL, GOAL_B, KILL, OUTBOX, TASK } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event, type R7Store } from "./r7-store.js";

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

function emitterSignals() {
  const emitter = new EventEmitter();
  return {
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
  };
}

const stopRow = {
  goal_id: GOAL,
  goalId: GOAL,
  kind: "stop_worker",
  attempts: 1,
  outbox_id: OUTBOX,
  claim_token: "tok-r36",
  task_id: TASK,
};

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
      contextBuilder: { build() { return { prompt_version: "p36", system: "s", user: "u" }; } },
      holder: "host-r36",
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
  const exit = serveUntilSignal({
    nodeEnv: "test",
    host,
    signals: emitterSignals().signals,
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

it("R36-01 rejecting recovery probes exhaust the stop lane and the host exits", async () => {
  const now = { value: 1_000_000 };
  const lane = await serveStopLane(
    () => Promise.reject(Object.assign(new Error("probe cancelled"), { code: "Aborted" })),
    now,
  );
  try {
    await driveUntil(lane, () => lane.ordinaryHung() >= 4, 3_000);
    expect(lane.ordinaryHung(), "four ordinary stop claims are hung").toBe(4);
    const started = Date.now();
    // The formal drain waits out the hung ordinary claims, then exits. That cap is 5s.
    while (lane.code() === "pending" && Date.now() - started < 8_000) {
      now.value += 2_000;
      lane.doorbell();
      await sleep(30);
    }
    expect(lane.lines().some((line) => line.includes("stop_lane.unrecoverable")), "rejections exhaust the recovery budget").toBe(true);
    expect(lane.code(), "the host enters controlled shutdown").toBe(1);
    expect(lane.ordinaryHung(), "hung ordinary claims keep their own slots").toBe(4);
  } finally {
    await lane.stop();
  }
}, 15_000);

it("R36-01 a reject and a timeout together exhaust the stop lane", async () => {
  const now = { value: 1_000_000 };
  let probes = 0;
  const lane = await serveStopLane((input) => {
    probes += 1;
    if (probes % 2 === 1) {
      return Promise.reject(Object.assign(new Error("probe cancelled"), { code: "Aborted" }));
    }
    return new Promise((_resolve, reject) => {
      const fail = () => reject(Object.assign(new Error("probe cancelled"), { code: "Aborted" }));
      if (input.signal?.aborted === true) fail();
      else input.signal?.addEventListener("abort", fail, { once: true });
    });
  }, now);
  try {
    await driveUntil(lane, () => lane.ordinaryHung() >= 4, 3_000);
    expect(lane.ordinaryHung(), "four ordinary stop claims are hung").toBe(4);
    const started = Date.now();
    while (lane.code() === "pending" && Date.now() - started < 8_000) {
      now.value += 2_000;
      lane.doorbell();
      await sleep(40);
    }
    expect(lane.lines().some((line) => line.includes("stop_lane.unrecoverable")), "a reject plus a timeout exhausts the budget").toBe(true);
    expect(lane.code(), "the host enters controlled shutdown").toBe(1);
  } finally {
    await lane.stop();
  }
}, 15_000);

it("R36-01 a valid stop claim inside the recovery budget executes", async () => {
  const now = { value: 1_000_000 };
  let probes = 0;
  const lane = await serveStopLane(() => {
    probes += 1;
    if (probes === 1) return Promise.reject(Object.assign(new Error("probe cancelled"), { code: "Aborted" }));
    if (probes === 2) return Promise.resolve([stopRow]);
    return Promise.resolve([]);
  }, now);
  try {
    await driveUntil(lane, () => lane.ordinaryHung() >= 4, 3_000);
    expect(lane.ordinaryHung(), "four ordinary stop claims are hung").toBe(4);
    const started = Date.now();
    while (!lane.lines().some((line) => line === "complete:tok-r36") && lane.code() === "pending" && Date.now() - started < 4_000) {
      now.value += 2_000;
      lane.doorbell();
      await sleep(30);
    }
    expect(lane.lines(), "the stop executes").toContain("complete:tok-r36");
    expect(lane.lines().some((line) => line.includes("stop_lane.unrecoverable")), "the lane recovers inside the budget").toBe(false);
    expect(lane.code(), "the host stays up").toBe("pending");
  } finally {
    await lane.stop();
  }
}, 12_000);

function event(goalSeq: number, type: string, payload: Record<string, unknown> = {}): R7Event {
  return {
    goal_seq: goalSeq,
    type,
    id: r7EventId(goalSeq),
    causation_id: goalSeq === 1 ? null : r7EventId(goalSeq - 1),
    payload,
  };
}

const received = (objective: string): R7Event => event(1, "goal.received", {
  objective,
  tenant_id: "tenant-r36",
  budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
  limits_snapshot: { turn_timeout_ms: 5_000, turn_token_reserve: 60_000, guard_delivery_max: 1_000, guard_causation_depth_max: 10_000 },
});

function killMachine() {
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
    async detectRunaway() {
      return null;
    },
  };
}

function routeStore(storeA: R7Store, storeB: R7Store, hangA: () => boolean, releaseA: Promise<unknown>) {
  const pick = (goal: string): R7Store => goal === GOAL ? storeA : storeB;
  return {
    ...storeB,
    readEvents(goal: string, afterSeq = 0, limit = 500, signal?: AbortSignal) {
      if (goal === GOAL && hangA()) return releaseA.then(() => storeA.readEvents(goal, afterSeq, limit));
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
    getGoal(goal?: string) {
      return pick(goal ?? GOAL).getGoal(goal);
    },
    takeOverForKill(goal: string, killId: string, taker: string) {
      return pick(goal).takeOverForKill(goal, killId, taker);
    },
  };
}

it("R36-02 a hung read of another Goal does not block operator.kill", async () => {
  const storeA = r7Store({ events: [received("goal a")], cursor: 0 });
  const eventsB: R7Event[] = [received("goal b")];
  for (let seq = 2; seq <= 200; seq += 1) eventsB.push(event(seq, "worker.output", { task_id: TASK }));
  eventsB.push(event(201, "operator.kill", { kill_id: KILL }));
  const storeB = r7Store({ events: eventsB, cursor: 0 });
  let hangA = false;
  let releaseHung: () => void = () => undefined;
  const hung = new Promise<void>((resolve) => { releaseHung = resolve; });
  const store = routeStore(storeA, storeB, () => hangA, hung);
  const registry = wireTestRegistry();
  const ports = buildLiveHostPorts(
    {
      store,
      executors: { get: (kind: string) => registry.create(kind).port },
      faults: { hit() {}, async pause() {} },
      machine: killMachine(),
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p36", system: "s", user: "u" }; } },
      holder: "host-r36",
      timeScale: 0.05,
    } as never,
    { wake: () => undefined, unsubs: [] },
  );
  ports.renewLease(GOAL);
  ports.renewLease(GOAL_B);
  await flushTicks(8);
  expect(ports.heldLeaseEpoch(GOAL), "goal A is leased").toBe(1);
  expect(ports.heldLeaseEpoch(GOAL_B), "goal B is leased").toBe(1);
  await ports.advanceGoal(GOAL);
  await ports.waitAdvances?.();
  hangA = true;
  const kill = ports.advance(GOAL_B, ports.heldLeaseEpoch(GOAL_B), KILL);
  const raced = await Promise.race([
    Promise.resolve(kill).then(() => "done" as const),
    sleep(1_500).then(() => "hung" as const),
  ]);
  const stopped = storeB.state.events.filter((row) => row.type === "goal.stopped");
  try {
    expect(raced, "goal B's kill advance finishes while goal A's read stays hung").toBe("done");
    expect(stopped, "goal B commits goal.stopped").toHaveLength(1);
    expect((stopped[0]?.payload as { reason?: string } | undefined)?.reason).toBe("kill_switch");
  } finally {
    releaseHung();
    await Promise.race([Promise.resolve(kill).then(() => undefined, () => undefined), sleep(400)]);
  }
}, 15_000);

function turnMachine(abortAt: number) {
  let runTurns = 0;
  return {
    runTurns: () => runTurns,
    machine: {
      rehydrate(events: R7Event[]) {
        const last = events.reduce((max, row) => Math.max(max, row.goal_seq), 0);
        return { seen: last };
      },
      step(state: { seen?: number }, seen: R7Event) {
        const seq = typeof seen.goal_seq === "number" ? seen.goal_seq : 0;
        return { state: { ...state, seen: Math.max(state?.seen ?? 0, seq) }, effects: [] };
      },
      projection() {
        return {
          state: "working",
          needs_turn: true,
          awaiting: { phase: "dispatch", attempt: 1, awaiting_seq: 1 },
          spent: { tokens: 0, agent_turns: 0 },
        };
      },
      emergencyStop() { return []; },
      detectRunaway(state: { seen?: number }) {
        if ((state?.seen ?? 0) >= abortAt) {
          return { detector: "no_progress", level: "abort", observed: state?.seen ?? 0, threshold: abortAt, task_id: null, turn_id: null };
        }
        return null;
      },
    },
    runtime: {
      runTurn() {
        runTurns += 1;
        return {};
      },
    },
  };
}

async function advanceForGuard(events: R7Event[], abortAt: number) {
  const turned = turnMachine(abortAt);
  const store = r7Store({ events, cursor: 0, goalsToAdvance: [GOAL] });
  const registry = wireTestRegistry();
  const ports = buildLiveHostPorts(
    {
      store,
      executors: { get: (kind: string) => registry.create(kind).port },
      faults: { hit() {}, async pause() {} },
      machine: turned.machine,
      policy: { check() { return { allow: true }; } },
      runtime: turned.runtime,
      contextBuilder: { build() { return { prompt_version: "p36", system: "s", user: "u", allowed_tools: ["stop"] }; } },
      holder: "host-r36",
    } as never,
    { wake: () => undefined, unsubs: [] },
  );
  const host = createOrchestrationHost(ports);
  await host.tick(1_000_000);
  await flushTicks(8);
  return { store, runTurns: turned.runTurns() };
}

function guardLevels(events: readonly R7Event[]): string[] {
  return events.filter((row) => row.type === "guard.escalated").map((row) => {
    const payload = row.payload;
    return typeof payload === "object" && payload !== null && typeof (payload as { level?: unknown }).level === "string"
      ? (payload as { level: string }).level
      : "";
  });
}

it("R36-03 a single batch that reaches abort does not start a turn", async () => {
  const events = [received("single batch"), event(2, "worker.output", { task_id: TASK })];
  const { store, runTurns } = await advanceForGuard(events, 2);
  const levels = guardLevels(store.state.events);
  expect(levels, "the ladder is persisted once").toEqual(["warn", "narrow_tools", "abort"]);
  expect(store.state.events.filter((row) => row.type === "agent.turn.started"), "no turn is persisted").toHaveLength(0);
  expect(runTurns, "runTurn is not called").toBe(0);
}, 20_000);

it("R36-03 the final batch that reaches abort does not start a turn", async () => {
  const events = [received("final batch")];
  for (let seq = 2; seq <= 201; seq += 1) events.push(event(seq, "worker.output", { task_id: TASK }));
  const { store, runTurns } = await advanceForGuard(events, 201);
  const levels = guardLevels(store.state.events);
  expect(levels, "the ladder is persisted once").toEqual(["warn", "narrow_tools", "abort"]);
  expect(store.state.events.filter((row) => row.type === "agent.turn.started"), "no turn is persisted").toHaveLength(0);
  expect(runTurns, "runTurn is not called").toBe(0);
}, 30_000);

class PromptBuilder {
  constructor(_deps: unknown) {}
  build() {
    return { prompt_version: "p36", system: "s", user: "u" };
  }
}

function startupDomain(
  store: unknown,
  prompts: { load: () => Promise<unknown> },
  runtime: { runTurn: () => Promise<unknown>; start?: () => Promise<unknown>; dispose?: () => void },
  extras: { detectRunaway?: () => unknown; allowedTools?: () => readonly string[] } = {},
) {
  return {
    EventStoreFactory: { create: () => store },
    Goal: { rehydrate: () => ({}) },
    step: () => ({ state: {}, effects: [] }),
    projection: () => ({ state: "working", needs_turn: false }),
    emergencyStop: () => [],
    check: () => ({ allow: true }),
    AgentRuntime: runtime,
    ContextBuilder: PromptBuilder,
    createStoreGoalView: () => ({ goal_id: GOAL }),
    createPromptStore: () => prompts,
    ...extras,
  };
}

function pendingStartup(mode: "prompt" | "store") {
  const unsubscribed: string[] = [];
  const listeners: Array<() => void> = [];
  let releaseSubs: Array<(value: () => void) => void> = [];
  let claims = 0;
  const disposed: string[] = [];
  const rejectWith = Object.assign(new Error(`${mode} rejected R36-SECRET-TOKEN /tmp/r36-secret-marker`), { exitCode: 78 });
  const store = {
    start() {
      if (mode === "store") return Promise.reject(rejectWith);
      return Promise.resolve();
    },
    claimCommands() {
      claims += 1;
      return Promise.resolve([]);
    },
    completeCommand() { return { ok: true }; },
    failCommand() { return { ok: true }; },
    withGoalTx(_goalId: string, _lease: unknown, run: (tx: unknown) => unknown) { return run({}); },
    withEmergencyTx(_goalId: string, run: (tx: unknown) => unknown) { return run({}); },
    subscribe(channel: string, onSignal: () => void) {
      listeners.push(onSignal);
      return new Promise<() => void>((resolve) => {
        releaseSubs.push(resolve);
      }).then(() => () => { unsubscribed.push(channel); });
    },
    recordHeartbeat() {},
    listKillPending() { return []; },
    takeOverForKill() {},
    resumeKill() {},
    listIncompleteKills() { return []; },
  };
  const wired = wireLiveHost({
    domain: startupDomain(
      store,
      { load: () => mode === "prompt" ? Promise.reject(rejectWith) : Promise.resolve() },
      {
        async runTurn() { return {}; },
        start() { return Promise.resolve(); },
        dispose() { disposed.push("runtime"); },
      },
      { detectRunaway: () => undefined, allowedTools: () => ["retry", "stop"] },
    ),
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r36",
    storeKind: "fake",
    storeConfig: {},
    knownSecrets: ["R36-SECRET-TOKEN"],
  });
  return {
    wired,
    listeners,
    unsubscribed,
    disposed,
    claims: () => claims,
    release() {
      const pending = releaseSubs;
      releaseSubs = [];
      for (const resolve of pending) resolve(() => undefined);
    },
  };
}

async function expectStartupRejects(mode: "prompt" | "store") {
  const started = pendingStartup(mode);
  expect(started.wired.ok, started.wired.ok ? "" : started.wired.detail).toBe(true);
  if (!started.wired.ok) return;
  for (const fire of started.listeners) fire();
  const outcome = await Promise.race([
    started.wired.started.then(() => "open" as const, (error: unknown) => error),
    sleep(400).then(() => "pending" as const),
  ]);
  try {
    expect(outcome, `${mode} startup rejects while subscriptions are pending`).not.toBe("pending");
    expect(outcome, `${mode} startup carries exit 78`).toMatchObject({ exitCode: 78 });
    expect(unhandled, `${mode} startup has no unhandled rejection`).toEqual([]);
    started.release();
    await flushTicks(4);
    expect(started.unsubscribed.sort(), "late subscriptions are removed").toEqual(["commands_ready", "goal_events"]);
    expect(started.disposed, "a started port is disposed").toEqual(["runtime"]);
    expect(started.claims(), "a startup doorbell does not claim").toBe(0);
  } finally {
    started.release();
    if (started.wired.ok) {
      await Promise.race([
        started.wired.started.then(() => undefined, () => undefined),
        sleep(400),
      ]);
    }
  }
}

it("R36-04 a prompt load rejection while subscriptions are pending exits cleanly", async () => {
  await expectStartupRejects("prompt");
});

it("R36-04 a port start rejection while subscriptions are pending exits cleanly", async () => {
  await expectStartupRejects("store");
});

async function childExits78(mode: "prompt" | "store") {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", join("tests", "unit", "orchestration", "application", "r36-startup-child.ts"), mode],
    { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
  child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
  const outcome = await Promise.race([
    once(child, "exit"),
    sleep(8_000).then(() => "alive" as const),
  ]);
  if (outcome === "alive") {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
  const detail = `mode=${mode} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)} outcome=${JSON.stringify(outcome)}`;
  expect(outcome, detail).not.toBe("alive");
  expect(outcome[0], detail).toBe(78);
  expect(stderr, detail).not.toContain("R36-SECRET-TOKEN");
  expect(stderr, detail).not.toContain("r36-secret-marker");
  expect(stderr, detail).not.toContain("UnhandledPromiseRejection");
  expect(stderr, detail).not.toContain("startup pending");
  const payload = JSON.parse(stdout.trim().split("\n").filter((line) => line.startsWith("{"))[0] ?? "{}") as { claims?: number; unsubscribed?: string[] };
  expect(payload.claims, detail).toBe(0);
  expect([...(payload.unsubscribed ?? [])].sort(), detail).toEqual(["commands_ready", "goal_events"]);
}

it("R36-04 a prompt-load child exits 78 with redacted stderr and zero claims", async () => {
  await childExits78("prompt");
}, 12_000);

it("R36-04 a port-start child exits 78 with redacted stderr and zero claims", async () => {
  await childExits78("store");
}, 12_000);

it("R36-04 a rejected first subscription still removes the second", async () => {
  const unsubscribed: string[] = [];
  let claims = 0;
  const store = {
    start() { return Promise.resolve(); },
    claimCommands() {
      claims += 1;
      return Promise.resolve([]);
    },
    completeCommand() { return { ok: true }; },
    failCommand() { return { ok: true }; },
    withGoalTx(_goalId: string, _lease: unknown, run: (tx: unknown) => unknown) { return run({}); },
    withEmergencyTx(_goalId: string, run: (tx: unknown) => unknown) { return run({}); },
    subscribe(channel: string) {
      if (channel === "goal_events") return Promise.reject(new Error("subscribe failed"));
      return Promise.resolve(() => { unsubscribed.push(channel); });
    },
    recordHeartbeat() {},
    listKillPending() { return []; },
    takeOverForKill() {},
    resumeKill() {},
    listIncompleteKills() { return []; },
  };
  const wired = wireLiveHost({
    domain: startupDomain(
      store,
      { load: () => Promise.resolve() },
      { async runTurn() { return {}; } },
      { detectRunaway: () => undefined, allowedTools: () => ["retry", "stop"] },
    ),
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r36",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await expect(wired.started).rejects.toThrow(/subscribe failed/);
  expect(unsubscribed, "the subscription that already resolved is removed").toEqual(["commands_ready"]);
  expect(claims, "a failed startup does not claim").toBe(0);
});

it("R36-05 formal assembly refuses a missing detectRunaway or allowedTools port", () => {
  const store = {
    start() { return Promise.resolve(); },
    claimCommands() { return Promise.resolve([]); },
    completeCommand() { return { ok: true }; },
    failCommand() { return { ok: true }; },
    withGoalTx(_goalId: string, _lease: unknown, run: (tx: unknown) => unknown) { return run({}); },
    withEmergencyTx(_goalId: string, run: (tx: unknown) => unknown) { return run({}); },
    subscribe() { return () => undefined; },
    recordHeartbeat() {},
    listKillPending() { return []; },
    takeOverForKill() {},
    resumeKill() {},
    listIncompleteKills() { return []; },
  };
  const base = {
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r36",
    storeKind: "fake",
    storeConfig: {},
  };
  const missingGuard = wireLiveHost({
    ...base,
    domain: startupDomain(store, { load: () => Promise.resolve() }, { async runTurn() { return {}; } }, {
      allowedTools: () => ["retry", "stop"],
    }),
  });
  const missingTools = wireLiveHost({
    ...base,
    domain: startupDomain(store, { load: () => Promise.resolve() }, { async runTurn() { return {}; } }, {
      detectRunaway: () => undefined,
    }),
  });
  expect(missingGuard.ok, "detectRunaway is required").toBe(false);
  expect(missingTools.ok, "allowedTools is required").toBe(false);
  if (!missingGuard.ok) expect(missingGuard.detail).toContain("detectRunaway");
  if (!missingTools.ok) expect(missingTools.detail).toContain("allowedTools");
});

it("R36-05 a small recover TurnRequest lists retry and stop only", async () => {
  const state = {
    phase: "recover",
    size: "small",
    retried: false,
    tasks: [{ id: TASK, status: "failed" }],
    current: { task_id: TASK },
    retries: 0,
  };
  const events = [received("small recover")];
  const view = advanceView({
    goalId: GOAL,
    projection: {
      state: "recover",
      needs_turn: true,
      awaiting: { phase: "recover", attempt: 1, awaiting_seq: 1 },
      spent: { tokens: 0, agent_turns: 0 },
    },
    events: events as never,
    killRequested: false,
    cursor: 1,
    lastSeq: 1,
    row: {},
  });
  const requests: string[][] = [];
  const allowedTools = (folded: unknown): string[] => {
    const record = typeof folded === "object" && folded !== null ? folded as { phase?: string; size?: string; retried?: boolean } : {};
    if (record.phase === "recover" && record.size === "small" && record.retried !== true) return ["retry", "stop"];
    return ["retry", "replan", "stop"];
  };
  const started = await prepareTurn({
    view,
    newTurnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FDV",
    allowedTools,
    foldedState: state,
    persisted: {
      async read() {
        return { cursor: 1, state, row: { kill_requested: false }, events, open_turn_id: null };
      },
      async noteDeliveries() {},
      rehydrate() { return state; },
      step(current: unknown) { return { state: current, effects: [] }; },
      projection() {
        return {
          state: "recover",
          needs_turn: true,
          awaiting: { phase: "recover", attempt: 1, awaiting_seq: 1 },
          spent: { tokens: 0, agent_turns: 0 },
        };
      },
      view(input: { projection: unknown; events: readonly { goal_seq: number; type: string }[]; row: Record<string, unknown>; cursor: number }) {
        return advanceView({
          goalId: GOAL,
          projection: input.projection,
          events: input.events as never,
          killRequested: input.row["kill_requested"] === true,
          cursor: input.cursor,
          lastSeq: Math.max(input.cursor, ...input.events.map((row) => row.goal_seq)),
          row: input.row,
        });
      },
    } as never,
    store: {
      async withGoalTx(_goalId: string, run: (tx: { append: () => unknown }) => unknown) {
        await Promise.resolve();
        return run({
          append() { return { goal_seq: 2, type: "agent.turn.started" }; },
          getCursor() { return 1; },
          readGoal() { return { kill_requested: false }; },
          writeProjection() {},
          writeCursor() {},
        });
      },
    },
    builder: {
      build() {
        return { prompt_version: "p36", allowed_tools: ["retry", "replan", "stop", "finish"], system: "s", user: "u" };
      },
    },
    runtime: {
      runTurn(request: { allowed_tools?: readonly string[] }) {
        requests.push([...(request.allowed_tools ?? [])]);
      },
    },
  });
  expect(started.started, "the small recover starts").toBe(true);
  expect(requests, "runTurn receives retry and stop").toEqual([["retry", "stop"]]);
  expect(requests.flat().filter((tool) => tool === "replan"), "replan is absent").toEqual([]);
});
