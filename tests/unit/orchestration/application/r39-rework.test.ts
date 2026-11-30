// R39 rework: incomplete task-context reads are retryable (R39-01); the tool hook awaits a guard
// evaluation covering the committed seq (R39-02); a pending same-host self-revoke blocks a stop on
// the un-revoked epoch (R39-03); shutdown drains active advance/guard transactions before dispose
// (R39-04); startup signals, pre-validation resource registration, and symmetric stop-lane failure
// accounting (R39-05).
import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { buildLiveHostPorts, buildTaskContext } from "../../../../src/orchestration/application/live-host-ports.js";
import { createOrchestrationHost, serveUntilSignal, wireLiveHost } from "../../../../src/orchestration/application/host.js";
import { frozenTurnTx } from "../../../../src/orchestration/application/frozen-store-bridge.js";
import { recordToolEvent } from "../../../../src/orchestration/application/turn.js";
import { someTokens } from "../../../helpers/builders.js";
import { flushTicks, minimalUpstreamDomain, wireTestRegistry } from "./r6-helpers.js";
import { GOAL, OUTBOX, TASK, TURN } from "./r7-ids.js";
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
  vi.useRealTimers();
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

function coded(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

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
    tenant_id: "tenant-r39",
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

function guardStops(events: readonly R7Event[]): R7Event[] {
  return events.filter((row) => row.type === "guard.escalated"
    && typeof row.payload === "object"
    && row.payload !== null
    && (row.payload as { level?: unknown }).level === "stop");
}

const stopRow = {
  goal_id: GOAL,
  goalId: GOAL,
  kind: "stop_worker",
  attempts: 1,
  outbox_id: OUTBOX,
  claim_token: "tok-r39",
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
      contextBuilder: { build() { return { prompt_version: "p39", system: "s", user: "u" }; } },
      holder: "host-r39",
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

// ---------------------------------------------------------------------------
// R39-01: incomplete task-context pages are retryable, never synthetic negative facts.
// ---------------------------------------------------------------------------

it("R39-01 a later event page failure rejects the task context without false start/exit facts", async () => {
  const events: R7Event[] = [received("task context page two")];
  events.push(event(2, "task.created", { task_id: TASK, role: "worker", workspace_ref: `ws/${TASK}` }));
  events.push(event(3, "worker.started", { task_id: TASK, outbox_id: OUTBOX }));
  events.push(event(4, "outbox.enqueued", { task_id: TASK, kind: "start_worker", outbox_id: OUTBOX }));
  for (let seq = 5; seq <= 500; seq += 1) events.push(event(seq, "worker.output", { task_id: TASK }));
  const store = {
    ...r7Store({ events: events.slice(0, 500), tasks: [{ task_id: TASK, goal_id: GOAL, role: "worker" }] }),
    readEvents(_goal: string, afterSeq = 0) {
      if (afterSeq === 0) return Promise.resolve(events.slice(0, 500));
      return Promise.reject(coded("StoreUnavailable", "page two unavailable"));
    },
  };
  const failure = await buildTaskContext(store as never, TASK, { budgetMs: 500 }).then(
    () => "resolved" as const,
    (error: unknown) => error as { code?: unknown; retryable?: unknown },
  );
  expect(failure, "the incomplete read is not a normal answer").not.toBe("resolved");
  if (failure === "resolved") return;
  expect(failure.code, "the caller can retry the read").toBe("StoreUnavailable");
  expect(failure.retryable, "the failure is explicitly retryable").toBe(true);
}, 10_000);

it("R39-01 a later event page timeout rejects retryably inside the read budget", async () => {
  const events: R7Event[] = [received("task context timeout")];
  events.push(event(2, "task.created", { task_id: TASK, role: "worker", workspace_ref: `ws/${TASK}` }));
  events.push(event(3, "outbox.enqueued", { task_id: TASK, kind: "start_worker", outbox_id: OUTBOX }));
  for (let seq = 4; seq <= 500; seq += 1) events.push(event(seq, "worker.output", { task_id: TASK }));
  const hung = new Promise<unknown>(() => undefined);
  const store = {
    ...r7Store({ events, tasks: [{ task_id: TASK, goal_id: GOAL, role: "worker" }] }),
    readEvents(_goal: string, afterSeq = 0) {
      if (afterSeq === 0) return Promise.resolve(events.slice(0, 500));
      return hung;
    },
  };
  const started = Date.now();
  const failure = await buildTaskContext(store as never, TASK, { budgetMs: 120 }).then(
    () => "resolved" as const,
    (error: unknown) => error as { code?: unknown; retryable?: unknown },
  );
  expect(Date.now() - started, "the read stays inside M5").toBeLessThan(3_000);
  expect(failure, "the timeout is not a normal answer").not.toBe("resolved");
  if (failure === "resolved") return;
  expect(failure.code).toBe("StoreUnavailable");
  expect(failure.retryable).toBe(true);
}, 10_000);

// ---------------------------------------------------------------------------
// R39-02: the tool hook waits for a guard evaluation covering the committed seq.
// ---------------------------------------------------------------------------

it("R39-02 a tool onEvent stays unsettled until the follow-up guard covers the committed seq", async () => {
  const store = r7Store({
    events: [received("tool guard seq"), event(2, "agent.turn.started", { turn_id: TURN })],
    cursor: 2,
    goalsToAdvance: [GOAL],
  });
  let calls = 0;
  let armed = false;
  let releaseFirst: (value: unknown) => void = () => undefined;
  const first = new Promise<unknown>((resolve) => { releaseFirst = resolve; });
  const machine = {
    rehydrate(rows: R7Event[]) {
      return { toolCalls: rows.filter((row) => row.type === "agent.tool.called").length };
    },
    step(state: { toolCalls?: number }, seen: R7Event) {
      return {
        state: { ...state, toolCalls: (state.toolCalls ?? 0) + (seen.type === "agent.tool.called" ? 1 : 0) },
        effects: [],
      };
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
      contextBuilder: { build() { return { prompt_version: "p39", system: "s", user: "u" }; } },
      holder: "host-r39",
      timeScale: 0.05,
    } as never,
    { wake: () => undefined, unsubs: [] },
  );
  const host = createOrchestrationHost(ports);
  ports.renewLease(GOAL);
  await flushTicks(8);
  await ports.advanceGoal(GOAL);
  await ports.waitAdvances?.();
  armed = true;
  // The earlier evaluation owns the Goal's guard slot and is stalled in the detector.
  const firstGuard = ports.detectRunaway?.("second");
  const started = Date.now();
  while (calls === 0 && Date.now() - started < 1_500) await flushTicks(4);
  expect(calls, "the first guard evaluation is in flight").toBe(1);
  const epoch = ports.heldLeaseEpoch(GOAL) ?? 1;
  const write = recordToolEvent({
    view: { goal_id: GOAL, open_turn_id: TURN },
    event: { kind: "called", name: "probe", turn_id: TURN, step: 1, preview: "{}" },
    sink: { aborted: false },
    leaseValid: true,
    store: {
      withGoalTx(goalId: string, run: (tx: unknown) => unknown) {
        return store.withGoalTx(goalId, { holder: "host-r39", epoch }, (tx) =>
          run(frozenTurnTx(tx as never, { open_turn_id: TURN, kill_requested: false, terminal: false })));
      },
    },
    persisted: {
      async read() {
        return {
          cursor: 2,
          row: { state: "working", kill_requested: false },
          events: store.state.events.slice(),
          open_turn_id: TURN,
        };
      },
      async noteDeliveries() {},
      rehydrate: machine.rehydrate,
      step: machine.step,
      projection: machine.projection,
      view: ({ projection, row, cursor, events }) => ({
        goal_id: GOAL,
        open_turn_id: TURN,
        kill_requested: false,
        terminal: false,
        needs_turn: true,
        phase: "dispatch",
        attempt: 1,
        awaiting_seq: cursor,
        row,
        cursor,
        events,
        ...projection,
      }),
    },
    onEvent: (_event, _sink, committedSeq) => host.noteTool(GOAL, committedSeq),
  });
  await flushTicks(20);
  const premature = await Promise.race([
    write.then(() => "done" as const),
    sleep(80).then(() => "pending" as const),
  ]);
  expect(premature, "onEvent is still waiting for the follow-up evaluation").toBe("pending");
  releaseFirst(null);
  await write;
  await flushTicks(20);
  try {
    expect(guardLevels(store.state.events), "the follow-up sees the new tool event").toContain("abort");
  } finally {
    await Promise.race([
      Promise.all([firstGuard ?? Promise.resolve()]).then(() => undefined, () => undefined),
      sleep(300),
    ]);
  }
}, 10_000);

// ---------------------------------------------------------------------------
// R39-03: a pending same-host self-revoke blocks a stop on the un-revoked epoch.
// ---------------------------------------------------------------------------

function stopMachine(escalation: { level: "revoke_lease" | "stop" }) {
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
      return {
        detector: "silent",
        level: escalation.level,
        observed: 1,
        threshold: 1,
        task_id: null,
        turn_id: null,
      };
    },
  };
}

it("R39-03 a failed same-host self-revoke keeps stop off the old epoch until a higher lease", async () => {
  const events: R7Event[] = [
    received("same host revoke"),
    event(2, "guard.escalated", { level: "warn", detector: "silent", observed: 1, threshold: 1 }),
    event(3, "guard.escalated", { level: "narrow_tools", detector: "silent", observed: 1, threshold: 1 }),
    event(4, "guard.escalated", { level: "abort", detector: "silent", observed: 1, threshold: 1 }),
    event(5, "guard.escalated", { level: "terminate", detector: "silent", observed: 1, threshold: 1 }),
  ];
  const baseStore = r7Store({ events, cursor: 5, goalsToAdvance: [GOAL] });
  let revokeFails = true;
  let revokeAttempts = 0;
  const revokedEpochs: number[] = [];
  const store = {
    ...baseStore,
    revokeLease(goal: string, holder: string, epoch: number) {
      revokeAttempts += 1;
      revokedEpochs.push(epoch);
      if (revokeFails) throw coded("StoreUnavailable", "revoke receipt lost");
      return baseStore.revokeLease(goal, holder, epoch);
    },
  };
  const registry = wireTestRegistry();
  const escalation = { level: "revoke_lease" as "revoke_lease" | "stop" };
  const ports = buildLiveHostPorts(
    {
      store,
      executors: { get: (kind: string) => registry.create(kind).port },
      faults: { hit() {}, async pause() {} },
      machine: stopMachine(escalation),
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p39", system: "s", user: "u" }; } },
      holder: "host-r39",
      timeScale: 0.05,
    } as never,
    { wake: () => undefined, unsubs: [] },
  );
  ports.renewLease(GOAL);
  await flushTicks(8);
  await ports.advanceGoal(GOAL);
  await ports.waitAdvances?.();
  await ports.detectRunaway?.("second").catch(() => undefined);
  await flushTicks(20);
  expect(guardLevels(store.state.events), "revoke_lease is persisted").toContain("revoke_lease");
  expect(revokeAttempts, "the self-revoke was attempted").toBeGreaterThan(0);
  const firstRevokeAttempts = revokeAttempts;
  // R40-05: the detector KEEPS returning `revoke_lease`. Later ticks must re-issue the pending
  // revoke without appending a second `revoke_lease` event, and never stop on the old epoch.
  for (let tick = 0; tick < 6; tick += 1) {
    await ports.advanceGoal(GOAL);
    await ports.waitAdvances?.();
    await ports.detectRunaway?.("second").catch(() => undefined);
    await flushTicks(8);
  }
  expect(revokeAttempts, "the pending self-revoke is re-issued on later ticks").toBeGreaterThan(firstRevokeAttempts);
  expect(guardStops(store.state.events), "no stop commits on the un-revoked epoch").toHaveLength(0);
  expect(guardLevels(store.state.events).filter((level) => level === "revoke_lease"), "the revoke level is recorded once").toHaveLength(1);
  // A successful revoke and a strictly higher lease let the same host finish the ladder.
  revokeFails = false;
  for (let tick = 0; tick < 8 && (ports.heldLeaseEpoch(GOAL) ?? 1) <= 1; tick += 1) {
    await ports.advanceGoal(GOAL);
    await ports.waitAdvances?.();
    await ports.detectRunaway?.("second").catch(() => undefined);
    await flushTicks(8);
  }
  expect(ports.heldLeaseEpoch(GOAL) ?? 0, "the old epoch is revoked and a higher one is held").toBeGreaterThan(1);
  // Only after the self-revoke completed does the detector escalate to stop.
  escalation.level = "stop";
  for (let tick = 0; tick < 8 && guardStops(store.state.events).length === 0; tick += 1) {
    await ports.advanceGoal(GOAL);
    await ports.waitAdvances?.();
    await ports.detectRunaway?.("second").catch(() => undefined);
    await flushTicks(8);
  }
  expect(guardStops(store.state.events), "stop commits only after the higher lease").toHaveLength(1);
  expect(guardLevels(store.state.events).filter((level) => level === "revoke_lease"), "still exactly one revoke_lease").toHaveLength(1);
  expect(revokedEpochs.every((epoch) => epoch === 1), "the pending revoke always names the old epoch").toBe(true);
}, 15_000);

// ---------------------------------------------------------------------------
// R39-04: shutdown tracks active advance/guard transactions before dispose.
// ---------------------------------------------------------------------------

it("R39-04 an unsettled advance transaction keeps the store open and shutdown non-zero", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const base = r7Store({ events: [received("shutdown advance")], cursor: 1, goalsToAdvance: [GOAL] });
    let hangTx = false;
    let releaseTx: () => void = () => undefined;
    const hung = new Promise<void>((resolve) => { releaseTx = resolve; });
    let disposed = false;
    const store = {
      ...base,
      withGoalTx(
        goal: string,
        lease: { holder: string; epoch: number },
        run: (tx: unknown) => unknown,
        signal?: AbortSignal,
      ) {
        if (hangTx) return hung.then(() => base.withGoalTx(goal, lease, run, signal));
        return base.withGoalTx(goal, lease, run, signal);
      },
      async dispose() { disposed = true; },
    };
    const registry = wireTestRegistry();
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
        contextBuilder: { build() { return { prompt_version: "p39", system: "s", user: "u" }; } },
        holder: "host-r39",
        timeScale: 0.05,
      } as never,
      { wake: () => undefined, unsubs: [] },
    );
    const host = createOrchestrationHost(ports);
    ports.renewLease(GOAL);
    await flushTicks(8);
    hangTx = true;
    const advance = ports.advanceGoal(GOAL) as Promise<void>;
    await flushTicks(8);
    const shutdown = host.shutdown();
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(1_500);
    const result = await shutdown;
    expect(result.exitCode, "an unconfirmed advance transaction is not exit 0").toBe(1);
    expect(disposed, "store.dispose never runs underneath the transaction").toBe(false);
    releaseTx();
    await Promise.race([advance.then(() => undefined, () => undefined), flushTicks(8)]);
  } finally {
    vi.useRealTimers();
  }
}, 15_000);

// ---------------------------------------------------------------------------
// R39-05: pre-validation resource registration, symmetric counters, startup signals.
// ---------------------------------------------------------------------------

function probeDomain(store: unknown) {
  const disposed: string[] = [];
  return {
    disposed,
    domain: {
      ...minimalUpstreamDomain({ create: () => store }),
      ContextBuilder: class {
        constructor() { throw new Error("context builder exploded"); }
        build() { return {}; }
      },
      createStoreGoalView: () => ({ dispose() { disposed.push("goalview"); } }),
      createPromptStore: () => ({
        dispose() { disposed.push("promptstore"); },
        load() { return Promise.resolve(); },
      }),
    },
  };
}

it("R39-05 GoalView and PromptStore are registered before the failing ContextBuilder", async () => {
  const base = r7Store({ events: [received("resource registration")], cursor: 1 });
  const probe = probeDomain({
    ...base,
    async dispose() { probe.disposed.push("store"); },
  });
  const wired = wireLiveHost({
    domain: probe.domain as never,
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r39",
    storeKind: "fake",
    storeConfig: {},
    onExecutorError() {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(false);
  if (wired.ok) return;
  await wired.cleanup?.();
  expect(probe.disposed, "created handles dispose even though the builder threw").toEqual(
    expect.arrayContaining(["goalview", "promptstore"]),
  );
});

it("R39-05 a disposable invalid executor is registered before port validation", async () => {
  const disposed: string[] = [];
  const registry = {
    create(kind: string) {
      if (kind === "stop_worker") {
        return {
          port: { kind },
          dispose() { disposed.push(`executor:${kind}`); },
        };
      }
      return {
        port: {
          kind,
          async execute() { return { kind: "complete", drafts: [] }; },
          async recover() { return { kind: "complete", drafts: [] }; },
          async cleanup() { return { confirmed_gone: true }; },
        },
        dispose() { disposed.push(`executor:${kind}`); },
      };
    },
  };
  const store = {
    ...r7Store({ events: [received("invalid executor")], cursor: 1 }),
    async dispose() {},
  };
  const wired = wireLiveHost({
    domain: minimalUpstreamDomain({ create: () => store }) as never,
    registry: registry as never,
    faults: { hit() {}, async pause() {} },
    holder: "host-r39",
    storeKind: "fake",
    storeConfig: {},
    onExecutorError() {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(false);
  if (wired.ok) return;
  await wired.cleanup?.();
  expect(disposed, "the invalid disposable executor is cleaned up").toContain("executor:stop_worker");
});

it("R39-05 a valid recovery receipt does not reset a contaminated failure window", async () => {
  const now = { value: 1_000_000 };
  let probes = 0;
  const lane = await serveStopLane(() => {
    probes += 1;
    if (probes === 1) return Promise.reject(coded("Aborted", "probe cancelled"));
    if (probes === 2) return Promise.resolve([stopRow]);
    return Promise.reject(coded("Aborted", "probe cancelled"));
  }, now);
  try {
    await driveUntil(lane, () => lane.ordinary() >= 4, 3_000);
    expect(lane.ordinary(), "four ordinary stop claims are hung").toBe(4);
    // Let the stop pulls hold their genuinely-unsettled tokens before the first recovery probe.
    await sleep(350);
    const started = Date.now();
    while (probes < 4 && lane.code() === "pending" && Date.now() - started < 6_000) {
      now.value += 2_000;
      lane.doorbell();
      await sleep(40);
    }
    expect(probes, "the recovery receipt and the second degradation ran").toBe(4);
    // Freeze the window: a reset counter would need a FIFTH probe to spend the budget again.
    // The corrected counter already requested the controlled stop on the fourth probe.
    await sleep(6_500);
    expect(probes, "no fifth probe is issued while the fatal stop is draining").toBe(4);
    expect(lane.lines().some((line) => line.includes("stop_lane.unrecoverable")), "the shared budget is spent").toBe(true);
    expect(lane.code(), "the host enters controlled shutdown").toBe(1);
  } finally {
    await lane.stop();
  }
}, 15_000);

// ---------------------------------------------------------------------------
// R39-05 (startup signals): the real src/main.ts subprocess.
// ---------------------------------------------------------------------------

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const HOOK = fileURLToPath(new URL("./r37-main-hook.mjs", import.meta.url));

function hostEnv(extra: Record<string, string | undefined>): Record<string, string | undefined> {
  const tokens = someTokens("r39main");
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
  releaseDispose: string;
  lines(): Array<Record<string, unknown>>;
  stderr(): string;
  exited: Promise<number | null>;
}

function startMain(scenario: string, registry?: string): RunningMain {
  const dir = mkdtempSync(join(tmpdir(), "c4-r39-"));
  dirs.push(dir);
  const logFile = join(dir, "world.jsonl");
  const harness = join(dir, "harness.json");
  const releaseDispose = join(dir, "release-dispose");
  writeFileSync(harness, JSON.stringify({
    runtime_kind: "fake",
    ...(registry !== undefined ? { registry } : {}),
  }));
  const env = hostEnv({
    R38_SCENARIO: scenario,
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

it("R39-05 a first signal during the sync-rejection cleanup exits 0", async () => {
  const run = startMain("sync-rejection", "missing_run_review");
  await waitForLine(run, "store.dispose.enter");
  run.child.kill("SIGTERM");
  await sleep(120);
  writeFileSync(run.releaseDispose, "go");
  const status = await Promise.race([run.exited, sleep(8_000).then(() => "alive" as const)]);
  try {
    expect(status, run.stderr().slice(0, 500)).toBe(0);
  } finally {
    if (run.child.exitCode === null) run.child.kill("SIGKILL");
  }
}, 15_000);

it("R39-05 a second signal during the sync-rejection cleanup exits 130", async () => {
  const run = startMain("sync-rejection", "missing_run_review");
  await waitForLine(run, "store.dispose.enter");
  run.child.kill("SIGTERM");
  await sleep(100);
  const before = Date.now();
  run.child.kill("SIGINT");
  const status = await Promise.race([run.exited, sleep(4_000).then(() => "alive" as const)]);
  try {
    expect(status, run.stderr().slice(0, 500)).toBe(130);
    expect(Date.now() - before, "the forced exit is immediate").toBeLessThan(2_000);
  } finally {
    if (run.child.exitCode === null) run.child.kill("SIGKILL");
  }
}, 15_000);
