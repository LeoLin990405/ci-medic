// R38 rework: startup signals close claims/doorbells immediately (R38-01); startup failures
// always enter concurrent, sentinel-checked cleanup (R38-02); the stop lane uses one unsettled
// ledger (R38-03); guard clock/read isolation and dirty follow-ups (R38-04); restart after a
// persisted revoke_lease and bounded getTaskContext (R38-05).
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
import { flushTicks, minimalUpstreamDomain, wireTestRegistry } from "./r6-helpers.js";
import { GOAL, GOAL_B, OUTBOX, TASK } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event, type R7Store } from "./r7-store.js";

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => { unhandled.push(reason); });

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

const DB_NOW_A = "2026-11-28T12:00:00.000Z";
const DB_NOW_B = "2026-11-28T12:02:01.000Z";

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
    tenant_id: "tenant-r38",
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

// ---------------------------------------------------------------------------
// R38-01: the real src/main.ts subprocess.
// ---------------------------------------------------------------------------

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const HOOK = fileURLToPath(new URL("./r37-main-hook.mjs", import.meta.url));

function hostEnv(extra: Record<string, string | undefined>): Record<string, string | undefined> {
  const tokens = someTokens("r38main");
  return {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: "/tmp",
    TMPDIR: process.env["TMPDIR"] ?? tmpdir(),
    DATABASE_URL: `postgres://app:${tokens.dbPassword}@127.0.0.1:1/cimedic`,
    CIMEDIC_LLM_PROVIDER: "scripted",
    CIMEDIC_TOKEN_VIEWER: tokens.viewer,
    CIMEDIC_TOKEN_OPERATOR: tokens.operator,
    CIMEDIC_TOKEN_ADMIN: tokens.admin,
    NODE_ENV: "test",
    ...extra,
  };
}

interface RunningMain {
  child: ChildProcess;
  logFile: string;
  releaseStart: string;
  releaseDispose: string;
  lines(): Array<Record<string, unknown>>;
  stderr(): string;
  exited: Promise<number | null>;
}

function startMain(scenario: "startup-signal" | "second-signal"): RunningMain {
  const dir = mkdtempSync(join(tmpdir(), "c4-r38-"));
  dirs.push(dir);
  const logFile = join(dir, "world.jsonl");
  const harness = join(dir, "harness.json");
  const releaseStart = join(dir, "release-start");
  const releaseDispose = join(dir, "release-dispose");
  writeFileSync(harness, JSON.stringify({ runtime_kind: "fake" }));
  const env = hostEnv({
    R38_SCENARIO: scenario,
    R38_RELEASE_START: releaseStart,
    R38_RELEASE_DISPOSE: releaseDispose,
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
  const lines = (): Array<Record<string, unknown>> => existsSync(logFile)
    ? readFileSync(logFile, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];
  return {
    child,
    logFile,
    releaseStart,
    releaseDispose,
    lines,
    stderr: () => err,
    exited: new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code))),
  };
}

async function waitForLine(run: RunningMain, call: string, budgetMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!run.lines().some((line) => line["call"] === call) && Date.now() - started < budgetMs) {
    await sleep(10);
  }
}

it("R38-01 SIGTERM during startup closes the buffered doorbell: late readiness claims nothing", async () => {
  const run = startMain("startup-signal");
  await waitForLine(run, "store.subscribe");
  // The handler is installed just after wireLiveHost returns; the subscription is the last step
  // before it, so a short margin covers the gap deterministically.
  await sleep(150);
  run.child.kill("SIGTERM");
  await waitForLine(run, "store.dispose.enter");
  writeFileSync(run.releaseStart, "go");
  await sleep(150);
  writeFileSync(run.releaseDispose, "go");
  const status = await Promise.race([run.exited, sleep(8_000).then(() => "alive" as const)]);
  const lines = run.lines();
  try {
    expect(status, run.stderr().slice(0, 500)).toBe(0);
    expect(lines.some((line) => line["call"] === "runtime.start.released"), "the late start resolved").toBe(true);
    expect(lines.some((line) => line["call"] === "store.claimCommands"), "no claim is pulled after the signal").toBe(false);
    expect(lines.some((line) => line["call"] === "store.acquireLease"), "no lease is acquired after the signal").toBe(false);
    expect(lines.some((line) => line["call"] === "store.dispose"), "the store disposed cleanly").toBe(true);
    expect(lines.filter((line) => line["call"] === "store.unsubscribe").length, "both subscriptions are removed").toBe(2);
  } finally {
    if (run.child.exitCode === null) run.child.kill("SIGKILL");
  }
}, 15_000);

it("R38-01 a second SIGINT during startup cleanup exits 130 immediately", async () => {
  const run = startMain("second-signal");
  await waitForLine(run, "store.subscribe");
  await sleep(150);
  run.child.kill("SIGTERM");
  await waitForLine(run, "store.dispose.enter");
  const before = Date.now();
  run.child.kill("SIGINT");
  const status = await Promise.race([run.exited, sleep(4_000).then(() => "alive" as const)]);
  try {
    expect(status, run.stderr().slice(0, 500)).toBe(130);
    expect(Date.now() - before, "the forced exit is immediate, not another cleanup wait").toBeLessThan(2_000);
    expect(run.lines().some((line) => line["call"] === "store.claimCommands")).toBe(false);
  } finally {
    if (run.child.exitCode === null) run.child.kill("SIGKILL");
  }
}, 15_000);

// ---------------------------------------------------------------------------
// R38-02: startup failure cleanup.
// ---------------------------------------------------------------------------

interface CleanupProbe {
  disposed: string[];
  errors: string[];
  store: Record<string, unknown>;
}

function cleanupProbe(opts: { hangDispose?: boolean; hangStoreStart?: boolean } = {}): CleanupProbe {
  const disposed: string[] = [];
  const errors: string[] = [];
  const store = {
    async start() {
      if (opts.hangStoreStart === true) throw new Error("store start exploded");
    },
    async dispose() {
      if (opts.hangDispose === true) {
        await new Promise(() => undefined);
        return;
      }
      disposed.push("store");
    },
    claimCommands() { return Promise.resolve([]); },
    completeCommand() { return Promise.resolve({ ok: true }); },
    failCommand() { return Promise.resolve({ ok: true }); },
    withGoalTx(_goal: string, _lease: unknown, run: (tx: unknown) => unknown) { return Promise.resolve(run({})); },
    withEmergencyTx(_goal: string, _lease: unknown, run: (tx: unknown) => unknown) { return Promise.resolve(run({})); },
    subscribe() { return () => undefined; },
    recordHeartbeat() {},
    listKillPending() { return []; },
    takeOverForKill() { return undefined; },
    resumeKill() {},
    listIncompleteKills() { return []; },
  };
  return { disposed, errors, store };
}

function throwingDomain(probe: CleanupProbe, runtimeDispose: () => void) {
  return {
    EventStoreFactory: { create: () => probe.store },
    Goal: { rehydrate: () => ({}) },
    step: () => ({ state: {}, effects: [] }),
    projection: () => ({ state: "working", needs_turn: false }),
    emergencyStop: () => [],
    check: () => ({ allow: true }),
    detectRunaway: () => undefined,
    allowedTools: () => ["retry", "stop"],
    AgentRuntime: { async runTurn() { return {}; }, dispose: runtimeDispose },
    createStoreGoalView: () => ({}),
    createPromptStore: () => ({ load: () => Promise.resolve() }),
    ContextBuilder: class {
      constructor() { throw new Error("context builder exploded"); }
      build() { return {}; }
    },
  };
}

it("R38-02 a post-creation sync throw disposes the store and the runtime", async () => {
  const probe = cleanupProbe();
  const wired = wireLiveHost({
    domain: throwingDomain(probe, () => probe.disposed.push("runtime")) as never,
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r38",
    storeKind: "fake",
    storeConfig: {},
    onExecutorError: (line) => probe.errors.push(line),
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(false);
  if (wired.ok) return;
  await wired.cleanup?.();
  expect(probe.disposed.sort(), "both created resources are disposed").toEqual(["runtime", "store"]);
  expect(probe.errors.some((line) => line.includes("startup cleanup timed out")), "a clean cleanup is not a timeout").toBe(false);
});

it("R38-02 a missing executor disposes the store created before it", async () => {
  const probe = cleanupProbe();
  const wired = wireLiveHost({
    domain: minimalUpstreamDomain({ create: () => probe.store }) as never,
    executorFactories: [],
    faults: { hit() {}, async pause() {} },
    holder: "host-r38",
    storeKind: "fake",
    storeConfig: {},
    onExecutorError: (line) => probe.errors.push(line),
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(false);
  if (wired.ok) return;
  await wired.cleanup?.();
  expect(probe.disposed, "the already-opened store is disposed").toContain("store");
});

it("R38-02 a later executor that throws disposes the store and the earlier executor", async () => {
  const probe = cleanupProbe();
  const registry = {
    create(kind: string) {
      if (kind === "stop_worker") throw new Error("missing executor stop_worker");
      return {
        port: {
          kind,
          async execute() { return { kind: "complete", drafts: [] }; },
          async recover() { return { kind: "complete", drafts: [] }; },
          async cleanup() { return { confirmed_gone: true }; },
        },
        dispose() { probe.disposed.push(`executor:${kind}`); },
      };
    },
  };
  const wired = wireLiveHost({
    domain: minimalUpstreamDomain({ create: () => probe.store }) as never,
    registry: registry as never,
    faults: { hit() {}, async pause() {} },
    holder: "host-r38",
    storeKind: "fake",
    storeConfig: {},
    onExecutorError: (line) => probe.errors.push(line),
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(false);
  if (wired.ok) return;
  await wired.cleanup?.();
  expect(probe.disposed, "the store and the earlier executor are disposed").toEqual(
    expect.arrayContaining(["store", "executor:start_worker"]),
  );
});

it("R38-02 a hung store.dispose never blocks the runtime disposer", async () => {
  const probe = cleanupProbe({ hangDispose: true });
  const wired = wireLiveHost({
    domain: throwingDomain(probe, () => probe.disposed.push("runtime")) as never,
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r38",
    storeKind: "fake",
    storeConfig: {},
    // The cleanup window is bounded; a hung store disposer must not hide the runtime one.
    timeScale: 0.001,
    onExecutorError: (line) => probe.errors.push(line),
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(false);
  if (wired.ok) return;
  const started = Date.now();
  await wired.cleanup?.();
  expect(probe.disposed, "the runtime disposed while the store hung").toContain("runtime");
  expect(Date.now() - started, "the bounded window returns").toBeLessThan(2_000);
});

it("R38-02 a fast clean cleanup emits no timeout diagnostic", async () => {
  const probe = cleanupProbe();
  const wired = wireLiveHost({
    domain: throwingDomain(probe, () => probe.disposed.push("runtime")) as never,
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r38",
    storeKind: "fake",
    storeConfig: {},
    onExecutorError: (line) => probe.errors.push(line),
  });
  expect(wired.ok).toBe(false);
  if (wired.ok) return;
  await wired.cleanup?.();
  expect(probe.errors.filter((line) => line.includes("startup cleanup timed out"))).toEqual([]);
});

// ---------------------------------------------------------------------------
// R38-03: one unsettled ledger under mixed faults.
// ---------------------------------------------------------------------------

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
      contextBuilder: { build() { return { prompt_version: "p38", system: "s", user: "u" }; } },
      holder: "host-r38",
      timeScale: 0.05,
      maxWorkers: 2,
      nowMs,
      onExecutorError(line: string) { logs.push(line); },
      executorLogger: { info() {}, warn() {}, error(line: string) { logs.push(line); } },
    } as never,
    hooks,
  );
  const host = createOrchestrationHost(ports);
  hooks.wake = () => host.doorbell();
  return { host, logs };
}

function emitterSignals() {
  const emitter = new EventEmitter();
  return {
    on(event: "SIGINT" | "SIGTERM", listener: () => void) { emitter.on(event, listener); },
    off(event: "SIGINT" | "SIGTERM", listener: () => void) { emitter.off(event, listener); },
    once(event: "SIGINT" | "SIGTERM", listener: () => void) { emitter.once(event, listener); },
  };
}

async function serveStopLane(
  claimCommands: (input: { kinds: readonly string[]; limit: number; signal?: AbortSignal }) => unknown,
  now: { value: number },
) {
  const seen: string[] = [];
  let ordinary = 0;
  const ordinaryResolvers: Array<(rows: unknown[]) => void> = [];
  const store = {
    claimCommands(input: { kinds: readonly string[]; limit: number; signal?: AbortSignal }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      if (input.limit === 1) return claimCommands(input);
      ordinary += 1;
      return new Promise((resolve) => { ordinaryResolvers.push(resolve); });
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
    ordinary: () => ordinary,
    code: () => code,
    doorbell() { host.doorbell(); },
    settleOrdinary() { ordinaryResolvers.shift()?.([]); },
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

it("R38-03 mixed ordinary/probe faults reach controlled shutdown instead of stranding stop_worker", async () => {
  const now = { value: 1_000_000 };
  let probes = 0;
  const lane = await serveStopLane((input) => {
    probes += 1;
    if (probes === 1) {
      // Probe 1 times out locally and stays genuinely unsettled.
      return new Promise(() => undefined);
    }
    // Later probes fail synchronously after the recovery boundary.
    throw Object.assign(new Error("probe refused"), { code: "StoreUnavailable" });
  }, now);
  try {
    await driveUntil(lane, () => lane.ordinary() >= 4, 3_000);
    expect(lane.ordinary(), "four ordinary stop claims hang").toBe(4);
    // Let the 250 ms (scaled) claim budget end so all four hold genuinely unsettled slots.
    await sleep(350);
    // Boundary 1: probe 1 is issued and times out (its slot stays in the unified ledger).
    now.value += 2_000;
    lane.doorbell();
    await sleep(80);
    expect(probes, "the first recovery probe is issued").toBe(1);
    // One ordinary request settles, leaving 3 ordinary + 1 hung probe = 4 blocking requests.
    lane.settleOrdinary();
    await sleep(60);
    // Two failed probes over the next windows exhaust the shared budget; the host must stop.
    const started = Date.now();
    while (lane.code() === "pending" && Date.now() - started < 8_000) {
      now.value += 2_000;
      lane.doorbell();
      await sleep(40);
    }
    expect(lane.lines().some((line) => line.includes("stop_lane.unrecoverable")), "the unified ledger reports exhaustion").toBe(true);
    expect(lane.code(), "the formal host enters controlled shutdown").toBe(1);
  } finally {
    await lane.stop();
  }
}, 20_000);

// ---------------------------------------------------------------------------
// R38-04: per-Goal clock, and a dirty follow-up for a committed tool event.
// ---------------------------------------------------------------------------

function routeTwo(storeA: R7Store, storeB: R7Store, state: { hangA: boolean; advancedB: boolean }) {
  const pick = (goal: string): R7Store => goal === GOAL ? storeA : storeB;
  return {
    ...storeB,
    readEvents(goal: string, afterSeq = 0, limit = 500, signal?: AbortSignal) {
      return pick(goal).readEvents(goal, afterSeq, limit, signal);
    },
    withGoalTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      if (goal === GOAL && state.hangA) return new Promise(() => undefined);
      const base = pick(goal);
      return base.withGoalTx(goal, lease, async (tx) => {
        if (goal === GOAL_B && state.advancedB) {
          const patched = { ...(tx as Record<string, unknown>), now: async () => DB_NOW_B };
          return run(patched);
        }
        return run(tx);
      }, signal);
    },
    withEmergencyTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      return pick(goal).withEmergencyTx(goal, lease, run, signal);
    },
    acquireLease(goal: string, holder: string, ttlMs?: number) { return pick(goal).acquireLease(goal, holder, ttlMs); },
    renewLease(goal: string, holder: string, epoch: number) { return pick(goal).renewLease(goal, holder, epoch); },
    releaseLease(goal: string, holder: string, epoch: number) { return pick(goal).releaseLease(goal, holder, epoch); },
    getGoal(goal?: string) { return pick(goal ?? GOAL).getGoal(goal); },
    takeOverForKill(goal: string, killId: string, taker: string) { return pick(goal).takeOverForKill(goal, killId, taker); },
  };
}

function clockMachine() {
  return {
    rehydrate() { return {}; },
    step(state: unknown) { return { state, effects: [] }; },
    projection() { return { state: "working", needs_turn: false }; },
    emergencyStop() { return []; },
    detectRunaway(_state: unknown, _limits: unknown, now: string) {
      return now === DB_NOW_B
        ? { detector: "silent", level: "abort", observed: 121, threshold: 120, task_id: null, turn_id: null }
        : null;
    },
  };
}

it("R38-04 Goal A's hung tx.now never stalls Goal B's silent escalation", async () => {
  const storeA = r7Store({ events: [received("goal a")], cursor: 0 });
  const storeB = r7Store({ events: [received("goal b")], cursor: 0 });
  const state = { hangA: false, advancedB: false };
  const store = routeTwo(storeA, storeB, state);
  const registry = wireTestRegistry();
  const ports = buildLiveHostPorts(
    {
      store,
      executors: { get: (kind: string) => registry.create(kind).port },
      faults: { hit() {}, async pause() {} },
      machine: clockMachine(),
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p38", system: "s", user: "u" }; } },
      holder: "host-r38",
      timeScale: 0.05,
    } as never,
    { wake: () => undefined, unsubs: [] },
  );
  ports.renewLease(GOAL);
  ports.renewLease(GOAL_B);
  await flushTicks(8);
  await ports.advanceGoal(GOAL);
  await ports.advanceGoal(GOAL_B);
  await ports.waitAdvances?.();
  state.hangA = true;
  state.advancedB = true;
  const started = Date.now();
  await ports.refreshGuardClock?.();
  await ports.detectRunaway?.("second");
  await flushTicks(20);
  expect(guardLevels(storeB.state.events), "goal B records abort from the fresh DB clock").toContain("abort");
  expect(Date.now() - started, "goal B does not wait for goal A's hung clock").toBeLessThan(1_000);
}, 10_000);

it("R38-04 a tool event committed while the guard is in flight runs an immediate follow-up", async () => {
  const store = r7Store({ events: [received("dirty guard")], cursor: 0, goalsToAdvance: [GOAL] });
  let calls = 0;
  let armed = false;
  let releaseFirst: (value: unknown) => void = () => undefined;
  const first = new Promise<unknown>((resolve) => { releaseFirst = resolve; });
  const machine = {
    rehydrate(events: R7Event[]) {
      return { toolCalls: events.filter((row) => row.type === "agent.tool.called").length };
    },
    step(state: { toolCalls?: number }, seen: R7Event) {
      const count = (state.toolCalls ?? 0) + (seen.type === "agent.tool.called" ? 1 : 0);
      return { state: { ...state, toolCalls: count }, effects: [] };
    },
    projection() { return { state: "working", needs_turn: false }; },
    emergencyStop() { return []; },
    detectRunaway(state: { toolCalls?: number }) {
      if (!armed) return null;
      calls += 1;
      if (calls === 1) return first;
      return (state.toolCalls ?? 0) > 0
        ? { detector: "repeat_tool_signature", level: "abort", observed: 1, threshold: 1, task_id: null, turn_id: null }
        : null;
    },
  };
  const registry = wireTestRegistry();
  const ports = buildLiveHostPorts(
    {
      store,
      executors: { get: (kind: string) => registry.create(kind).port },
      faults: { hit() {}, async pause() {} },
      machine,
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p38", system: "s", user: "u" }; } },
      holder: "host-r38",
      timeScale: 0.05,
    } as never,
    { wake: () => undefined, unsubs: [] },
  );
  ports.renewLease(GOAL);
  await flushTicks(8);
  const epoch = ports.heldLeaseEpoch(GOAL) ?? 1;
  // Establish the fold WITHOUT arming the detector.
  await ports.advanceGoal(GOAL);
  await ports.waitAdvances?.();
  armed = true;
  // The first explicit evaluation hangs in the detector and owns this Goal's single-flight slot.
  const firstGuard = ports.detectRunaway?.("second");
  const hung = Date.now();
  while (calls === 0 && Date.now() - hung < 1_000) await flushTicks(4);
  expect(calls, "the first guard evaluation is in flight").toBe(1);
  // Commit the tool event while the first evaluation is still running.
  await store.withGoalTx(GOAL, { holder: "host-r38", epoch }, async (tx: { appendEvents: (rows: readonly Record<string, unknown>[]) => Promise<unknown> }) => {
    await tx.appendEvents([{
      type: "agent.tool.called",
      v: 1,
      actor: "agent",
      idem_key: "agent.tool.called:r38",
      causation_id: r7EventId(1),
      payload: { task_id: TASK, turn_id: null, tool: "probe" },
    }]);
  });
  const advance = ports.advanceGoal(GOAL);
  await flushTicks(20);
  releaseFirst(null);
  const started = Date.now();
  while (!guardLevels(store.state.events).includes("abort") && Date.now() - started < 1_500) {
    await flushTicks(8);
    await sleep(10);
  }
  try {
    expect(guardLevels(store.state.events), "the follow-up sees the newly committed tool event").toContain("abort");
  } finally {
    releaseFirst(null);
    await Promise.race([
      Promise.all([firstGuard ?? Promise.resolve(), advance]).then(() => undefined, () => undefined),
      sleep(500),
    ]);
  }
}, 10_000);

// ---------------------------------------------------------------------------
// R38-05: restart after a persisted revoke_lease, and bounded task context.
// ---------------------------------------------------------------------------

function stopMachine(state: { escalate: boolean }) {
  return {
    rehydrate(events: R7Event[]) { return { seen: events.length }; },
    step(state: { stopped?: boolean }, seen: R7Event) {
      if (seen.type === "guard.escalated" && (seen.payload as { level?: unknown } | undefined)?.level === "stop") {
        return {
          state: { ...state, stopped: true },
          effects: [{ effect: "emit", type: "goal.stopped", draft: { reason: "runaway_detected", summary: "guard stop", side_effects: [] } }],
        };
      }
      return { state, effects: [] };
    },
    projection(state: { stopped?: boolean }) { return { state: state?.stopped === true ? "stopped" : "working", needs_turn: false }; },
    emergencyStop() { return []; },
    detectRunaway() {
      return state.escalate
        ? { detector: "silent", level: "stop", observed: 1, threshold: 1, task_id: null, turn_id: null }
        : null;
    },
  };
}

it("R38-05 a restart with persisted revoke_lease commits stop without revoking its fresh epoch", async () => {
  const events: R7Event[] = [
    received("restart revoke"),
    event(2, "guard.escalated", { level: "warn", detector: "silent", observed: 1, threshold: 1 }),
    event(3, "guard.escalated", { level: "narrow_tools", detector: "silent", observed: 1, threshold: 1 }),
    event(4, "guard.escalated", { level: "abort", detector: "silent", observed: 1, threshold: 1 }),
    event(5, "guard.escalated", { level: "terminate", detector: "silent", observed: 1, threshold: 1 }),
    event(6, "guard.escalated", { level: "revoke_lease", detector: "silent", observed: 1, threshold: 1 }),
  ];
  const baseStore = r7Store({ events, cursor: 6, goalsToAdvance: [GOAL] });
  let revokes = 0;
  const store = {
    ...baseStore,
    revokeLease(goal: string, holder: string, epoch: number) {
      revokes += 1;
      return baseStore.revokeLease(goal, holder, epoch);
    },
  };
  const registry = wireTestRegistry();
  const escalation = { escalate: false };
  const ports = buildLiveHostPorts(
    {
      store,
      executors: { get: (kind: string) => registry.create(kind).port },
      faults: { hit() {}, async pause() {} },
      machine: stopMachine(escalation),
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p38", system: "s", user: "u" }; } },
      holder: "host-r38",
      timeScale: 0.05,
    } as never,
    { wake: () => undefined, unsubs: [] },
  );
  ports.renewLease(GOAL);
  await flushTicks(8);
  await ports.advanceGoal(GOAL);
  await ports.waitAdvances?.();
  escalation.escalate = true;
  await ports.detectRunaway?.("second");
  await flushTicks(20);
  expect(revokes, "the fresh epoch is not revoked").toBe(0);
  expect(guardLevels(store.state.events), "the stop level commits").toContain("stop");
  expect(store.state.events.filter((row) => row.type === "goal.stopped"), "goal.stopped is committed").toHaveLength(1);
}, 10_000);

it("R38-05 an unrelated stalled early page is a retryable task-context failure (R39-01)", async () => {
  const store = r7Store({
    events: [received("bounded task context")],
    tasks: [{ task_id: TASK, role: "worker", state: "running", workspace_ref: `ws/${TASK}` }],
  });
  let signal: AbortSignal | undefined;
  const hung = new Promise<void>(() => undefined);
  const routed = {
    ...store,
    readEvents(_goal: string, _afterSeq = 0, _limit = 500, seen?: AbortSignal) {
      signal = seen;
      return hung.then(() => []);
    },
  };
  const started = Date.now();
  const failure = await buildTaskContextForTest(routed, TASK).then(
    () => "resolved" as const,
    (error: unknown) => error as { code?: unknown; retryable?: unknown },
  );
  expect(Date.now() - started, "the local deadline stays inside M5").toBeLessThan(3_000);
  expect(failure, "a stalled page is not a normal answer").not.toBe("resolved");
  if (failure === "resolved") return;
  expect(failure, "the deadline is retryable").toMatchObject({ code: "StoreUnavailable", retryable: true });
  expect(signal?.aborted, "the stalled page is cancelled at the deadline").toBe(true);
}, 10_000);

async function buildTaskContextForTest(store: unknown, taskId: string): Promise<Record<string, unknown> | null> {
  const { buildTaskContext } = await import("../../../../src/orchestration/application/live-host-ports.js");
  return buildTaskContext(store as never, taskId, { budgetMs: 120 });
}
