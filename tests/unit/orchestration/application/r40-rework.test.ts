// R40 rework regressions:
// R40-01 retryable StoreUnavailable from a stop executor settles as retry_in_ms 200;
// R40-02 a readable operator.kill drives takeover without waiting for a hung getGoal;
// R40-03 a healthy batch longer than the row-lock budget completes without takeover/dead-letter;
// R40-04 a detector throw or failed abort append fails the tool onEvent;
// R40-05 recorded revoke_lease is reconciled with the unfinished self-revoke before duplicates;
// R40-06 shutdown drains the underlying C2 withGoalTx and guard clock read;
// R40-07 async startup-rejection cleanup resolves through the shared startup-signal exit.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { buildLiveHostPorts } from "../../../../src/orchestration/application/live-host-ports.js";
import { createOrchestrationHost } from "../../../../src/orchestration/application/host.js";
import { frozenTurnTx } from "../../../../src/orchestration/application/frozen-store-bridge.js";
import { recordToolEvent } from "../../../../src/orchestration/application/turn.js";
import { pollKillSlot } from "../../../../src/orchestration/application/scheduler.js";
import { someTokens } from "../../../helpers/builders.js";
import { flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { GOAL, OUTBOX, TASK, TURN } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event } from "./r7-store.js";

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
    tenant_id: "tenant-r40",
    budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
    limits_snapshot: {
      turn_timeout_ms: 120_000,
      turn_token_reserve: 60_000,
      guard_delivery_max: 1_000,
      guard_causation_depth_max: 10_000,
    },
  });
}

const operatorKill = (goalSeq: number, killId: string): R7Event =>
  event(goalSeq, "operator.kill", { scope: "goal", kill_id: killId });

function killDomain() {
  return {
    rehydrate(seen: R7Event[]) {
      const killed = seen.some((row) => row.type === "operator.kill" || row.type === "goal.stopped");
      return killed ? { phase: "stopped", terminal: true, stop_reason: "kill_switch" } : { phase: "working" };
    },
    step(state: unknown, seen: R7Event) {
      if (seen.type === "operator.kill") {
        return {
          state: { phase: "stopped", terminal: true, stop_reason: "kill_switch" },
          effects: [{
            effect: "emit",
            type: "goal.stopped",
            draft: { reason: "kill_switch", summary: "kill_switch: operator kill", side_effects: [] },
          }],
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
  };
}

function portsOver(store: unknown, machine: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const registry = wireTestRegistry();
  return buildLiveHostPorts(
    {
      store,
      executors: { get: (kind: string) => registry.create(kind).port },
      faults: { hit() {}, async pause() {} },
      machine,
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p40", system: "s", user: "u" }; } },
      holder: "host-r40",
      timeScale: 0.05,
      ...extra,
    } as never,
    { wake: () => undefined, unsubs: [] },
  );
}

function guardLevels(events: readonly R7Event[]): string[] {
  return events.filter((row) => row.type === "guard.escalated").map((row) => {
    const payload = row.payload;
    return typeof payload === "object" && payload !== null && typeof (payload as { level?: unknown }).level === "string"
      ? (payload as { level: string }).level
      : "";
  });
}

function stoppedReasons(events: readonly R7Event[]): string[] {
  return events.filter((row) => row.type === "goal.stopped").map((row) => {
    const payload = row.payload;
    return typeof payload === "object" && payload !== null && typeof (payload as { reason?: unknown }).reason === "string"
      ? (payload as { reason: string }).reason
      : "";
  });
}

// ---------------------------------------------------------------------------
// R40-01: a propagated retryable StoreUnavailable is a retry, never dead{executor_failed}.
// ---------------------------------------------------------------------------

it("R40-01 a stop executor that propagates a retryable StoreUnavailable settles at 200 ms and re-claims", async () => {
  const failures: Array<{ retry_in_ms?: number; dead?: unknown; error?: string }> = [];
  const completed: string[] = [];
  const first = { goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 2, outbox_id: OUTBOX, claim_token: "tok-r40-a", task_id: TASK };
  const second = { ...first, claim_token: "tok-r40-b" };
  let stage = 0;
  const host = createOrchestrationHost({
    holder: "host-r40",
    claim(lane: string) {
      if (lane !== "stop") return undefined;
      if (stage === 0) { stage = 1; return first; }
      if (stage === 1 && failures.length > 0) { stage = 2; return second; }
      return undefined;
    },
    runningCount: () => 0,
    execute: () => Promise.resolve({ kind: "complete", drafts: [] }),
    recover(command: { claim_token: string }) {
      if (command.claim_token === first.claim_token) {
        // The C6 executor propagates `getTaskContext`'s retryable StoreUnavailable directly.
        return Promise.reject(Object.assign(new Error("task context read incomplete: deadline"), {
          code: "StoreUnavailable",
          retryable: true,
        }));
      }
      return Promise.resolve({ kind: "complete", drafts: [] });
    },
    cleanup: () => ({ confirmed_gone: true }),
    confirmGone: () => true,
    failCommand(_outbox: string, _token: string, failure: { retry_in_ms?: number; dead?: unknown; error?: string }) {
      failures.push(failure);
      return Promise.resolve({ ok: true, state: "pending" });
    },
    completeCommand(_outbox: string, token: string) {
      completed.push(token);
      return Promise.resolve({ ok: true });
    },
    listGoalsToAdvance: () => [],
    writeHeartbeat() {},
    listKillPending: () => [],
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() { return []; },
    resumeKill() {},
    onExecutorError: () => {},
    scheduleTimer: () => () => {},
  } as never);
  try {
    host.doorbell();
    await flushTicks(40);
    expect(failures, "the first recover is settled").toHaveLength(1);
    expect(failures[0]!.dead, "a temporary storage failure is never dead{executor_failed}").toBeUndefined();
    expect(failures[0]!.retry_in_ms, "the stop retry cadence is 200 ms").toBe(200);
    expect(failures[0]!.error ?? "", "the storage failure is retained").toMatch(/StoreUnavailable|task context/);
    // The store recovered: the same command is claimed again and completes.
    for (let tick = 0; tick < 40 && completed.length === 0; tick += 1) {
      host.doorbell();
      await flushTicks(4);
    }
    expect(completed, "the recovered command re-claims and completes").toEqual([second.claim_token]);
  } finally {
    host.closeClaims();
  }
}, 10_000);

// ---------------------------------------------------------------------------
// R40-02: the already-read operator.kill drives takeover without a hung getGoal.
// ---------------------------------------------------------------------------

it("R40-02 a hung getGoal never blocks kill takeover and its calls stay bounded", async () => {
  const killId = "k_01ARZ3NDEKTSV4RRFFQ69G5R40";
  const base = r7Store({
    events: [received("cold start kill"), operatorKill(2, killId)],
    cursor: 0,
    goal: { kill_requested: true },
    // C2's cold-start list returns Goal ids only.
    killPending: [{ goal_id: GOAL, kill_id: "" }],
    takeoverEpoch: 3,
  });
  const hung = new Promise<unknown>(() => undefined);
  let getGoalCalls = 0;
  const store = {
    ...base,
    listKillPending() { return [{ goal_id: GOAL, kill_id: "" }]; },
    asyncLists: true,
    getGoal() { getGoalCalls += 1; return hung; },
  };
  const ports = portsOver(store, killDomain());
  for (let scan = 0; scan < 5; scan += 1) {
    await pollKillSlot(ports as never);
  }
  await flushTicks(20);
  expect(stoppedReasons(base.state.events), "the readable operator.kill drives goal.stopped").toContain("kill_switch");
  expect(store.calls.takeOvers.length, "takeover runs from the event kill id").toBeGreaterThanOrEqual(1);
  expect(getGoalCalls, "hung getGoal requests are deduped and bounded").toBeLessThanOrEqual(1);
}, 10_000);

// ---------------------------------------------------------------------------
// R40-03: the row-lock budget does not bound pagination/noteDelivery/commit.
// ---------------------------------------------------------------------------

it("R40-03 a healthy uncontended batch longer than 500 ms completes without takeover or dead letters", async () => {
  const killId = "k_01ARZ3NDEKTSV4RRFFQ69G5R41";
  const store = r7Store({
    events: [
      received("slow but healthy batch"),
      operatorKill(2, killId),
      event(3, "worker.output", { task_id: TASK }),
      event(4, "worker.output", { task_id: TASK }),
    ],
    cursor: 0,
    goal: { kill_requested: true },
    killPending: [{ goal_id: GOAL, kill_id: killId }],
    takeoverEpoch: 3,
    rowLock: true,
    // Three deliveries x 40 ms is comfortably beyond the 25 ms scaled row-lock budget.
    onNoteDelivery: () => sleep(40),
  });
  const ports = portsOver(store, killDomain());
  try {
    const advancing = ports.advance(GOAL, 1, killId);
    await Promise.race([advancing.then(() => undefined, () => undefined), sleep(4_000)]);
    await flushTicks(20);
    expect(stoppedReasons(store.state.events), "the kill reaches goal.stopped").toContain("kill_switch");
    expect(store.state.events.filter((row) => row.type === "goal.stopped" && (row.payload as { reason?: string } | undefined)?.reason === "internal_error"),
      "a slow healthy batch is never an internal error").toHaveLength(0);
    expect(store.calls.takeOvers, "no false takeover on an uncontended lock").toHaveLength(0);
    expect(store.state.deadLetters, "no false dead letter from repeated deliveries").toHaveLength(0);
  } finally {
    await ports.releaseLeases().catch(() => undefined);
  }
}, 10_000);

// ---------------------------------------------------------------------------
// R40-04: a detector throw or a rolled-back abort append fails the tool onEvent.
// ---------------------------------------------------------------------------

function guardedToolWrite(
  ports: ReturnType<typeof portsOver>,
  machine: Record<string, unknown>,
  store: { withGoalTx: (...args: never[]) => unknown; state: { events: R7Event[] } },
) {
  const host = createOrchestrationHost(ports);
  return recordToolEvent({
    view: { goal_id: GOAL, open_turn_id: TURN },
    event: { kind: "called", name: "probe", turn_id: TURN, step: 1, preview: "{}" },
    sink: { aborted: false },
    leaseValid: true,
    store: {
      withGoalTx(goalId: string, run: (tx: unknown) => unknown) {
        const epoch = ports.heldLeaseEpoch(GOAL) ?? 1;
        return (store.withGoalTx as unknown as (
          goal: string,
          lease: { holder: string; epoch: number },
          callback: (tx: unknown) => unknown,
        ) => unknown)(goalId, { holder: "host-r40", epoch }, (tx) =>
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
      rehydrate: machine["rehydrate"],
      step: machine["step"],
      projection: machine["projection"],
      view: ({ projection, row, cursor, events }: { projection: unknown; row: unknown; cursor: number; events: R7Event[] }) => ({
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
        ...(projection as Record<string, unknown>),
      }),
    },
    onEvent: (_event, _sink, committedSeq) => host.noteTool(GOAL, committedSeq),
  });
}

function toolMachine(detect: () => unknown) {
  return {
    rehydrate(rows: R7Event[]) { return { tools: rows.filter((row) => row.type === "agent.tool.called").length }; },
    step(state: unknown) { return { state, effects: [] }; },
    projection() { return { state: "working", needs_turn: false }; },
    emergencyStop() { return []; },
    detectRunaway() { return detect(); },
  };
}

async function seedGuardedGoal(ports: ReturnType<typeof portsOver>) {
  ports.renewLease(GOAL);
  await flushTicks(8);
  await ports.advanceGoal?.(GOAL);
  await ports.waitAdvances?.();
}

it("R40-04a a guard detector throw is surfaced to the tool onEvent", async () => {
  const base = r7Store({
    events: [received("guard detector throw"), event(2, "agent.turn.started", { turn_id: TURN })],
    cursor: 2,
    goalsToAdvance: [GOAL],
  });
  let armed = false;
  const machine = toolMachine(() => {
    if (!armed) return null;
    throw coded("DetectorCrashed", "detector threw");
  });
  const ports = portsOver(base, machine);
  await seedGuardedGoal(ports);
  armed = true;
  await expect(guardedToolWrite(ports, machine, base as never), "an unconfirmed detector cannot resolve onEvent")
    .rejects.toThrow(/detector/i);
  await ports.releaseLeases().catch(() => undefined);
}, 10_000);

it("R40-04b a rolled-back abort append is surfaced to the tool onEvent", async () => {
  const base = r7Store({
    events: [received("guard append rollback"), event(2, "agent.turn.started", { turn_id: TURN })],
    cursor: 2,
    goalsToAdvance: [GOAL],
  });
  const store = guardAppendStore(base, "abort", "throw");
  let armed = false;
  const machine = toolMachine(() => (armed
    ? { detector: "silent", level: "abort", observed: 1, threshold: 1, task_id: null, turn_id: null }
    : null));
  const ports = portsOver(store, machine);
  await seedGuardedGoal(ports);
  armed = true;
  await expect(guardedToolWrite(ports, machine, store as never), "an uncommitted abort cannot resolve onEvent")
    .rejects.toThrow(/StoreUnavailable|guard/i);
  expect(guardLevels(base.state.events), "the rolled-back abort never appears").not.toContain("abort");
  await ports.releaseLeases().catch(() => undefined);
}, 10_000);

// ---------------------------------------------------------------------------
// R40-05: reconcile recorded revoke_lease with an unfinished self-revoke.
// ---------------------------------------------------------------------------

function stopMachine(escalation: { level: "revoke_lease" | "stop" }) {
  return {
    rehydrate(rows: R7Event[]) { return { seen: rows.length }; },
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
      return { detector: "silent", level: escalation.level, observed: 1, threshold: 1, task_id: null, turn_id: null };
    },
  };
}

const GUARD_PREFIX: R7Event[] = [
  event(2, "guard.escalated", { level: "warn", detector: "silent", observed: 1, threshold: 1 }),
  event(3, "guard.escalated", { level: "narrow_tools", detector: "silent", observed: 1, threshold: 1 }),
  event(4, "guard.escalated", { level: "abort", detector: "silent", observed: 1, threshold: 1 }),
  event(5, "guard.escalated", { level: "terminate", detector: "silent", observed: 1, threshold: 1 }),
];

function guardAppendStore(
  base: ReturnType<typeof r7Store>,
  level: "abort" | "revoke_lease" | "stop",
  mode: "throw" | "commit_unknown",
) {
  let seen = false;
  return {
    ...base,
    withGoalTx(
      goal: string,
      lease: { holder: string; epoch: number },
      run: (tx: unknown) => unknown,
      signal?: AbortSignal,
    ) {
      let hit = false;
      const pending = base.withGoalTx(goal, lease, (tx) => {
        const raw = tx as { appendEvents?: (drafts: readonly Record<string, unknown>[]) => unknown };
        const original = raw.appendEvents?.bind(tx);
        if (original !== undefined) {
          raw.appendEvents = (drafts: readonly Record<string, unknown>[]) => {
            const match = drafts.some((draft) => draft["type"] === "guard.escalated"
              && (draft["payload"] as { level?: unknown } | undefined)?.level === level);
            if (match && !seen) {
              seen = true;
              hit = true;
              if (mode === "throw") throw coded("StoreUnavailable", "guard append rolled back");
            }
            return original(drafts);
          };
        }
        return run(tx);
      }, signal);
      if (mode === "commit_unknown") {
        return Promise.resolve(pending).then((out) => {
          if (hit) throw Object.assign(new Error("revoke append receipt lost"), { code: "StoreUnavailable", commit_unknown: true });
          return out;
        });
      }
      return pending;
    },
  };
}

it("R40-05a a failed self-revoke reissues revoke_lease on later ticks without a duplicate event", async () => {
  const base = r7Store({
    events: [received("same host revoke"), ...GUARD_PREFIX],
    cursor: 5,
    goalsToAdvance: [GOAL],
  });
  let revokeFails = true;
  let revokeAttempts = 0;
  const revokedEpochs: number[] = [];
  const store = {
    ...base,
    revokeLease(goal: string, holder: string, epoch: number) {
      revokeAttempts += 1;
      revokedEpochs.push(epoch);
      if (revokeFails) throw coded("StoreUnavailable", "revoke receipt lost");
      return base.revokeLease(goal, holder, epoch);
    },
  };
  const escalation = { level: "revoke_lease" as "revoke_lease" | "stop" };
  const ports = portsOver(store, stopMachine(escalation));
  await seedGuardedGoal(ports);
  expect(revokeAttempts, "the first self-revoke was attempted").toBeGreaterThan(0);
  const first = revokeAttempts;
  for (let tick = 0; tick < 6; tick += 1) {
    await ports.detectRunaway?.("second").catch(() => undefined);
    await flushTicks(8);
  }
  expect(revokeAttempts, "later ticks re-issue the pending revoke").toBeGreaterThan(first);
  expect(guardLevels(base.state.events).filter((level) => level === "revoke_lease"), "exactly one revoke_lease event").toHaveLength(1);
  expect(stoppedReasons(base.state.events), "no stop on the unrevoked old epoch").toHaveLength(0);
  revokeFails = false;
  for (let tick = 0; tick < 8 && (ports.heldLeaseEpoch(GOAL) ?? 1) <= 1; tick += 1) {
    await ports.detectRunaway?.("second").catch(() => undefined);
    await flushTicks(8);
  }
  if ((ports.heldLeaseEpoch(GOAL) ?? 1) > 1) {
    escalation.level = "stop";
    for (let tick = 0; tick < 8 && stoppedReasons(base.state.events).length === 0; tick += 1) {
      await ports.detectRunaway?.("second").catch(() => undefined);
      await flushTicks(8);
    }
  }
  expect(revokedEpochs.every((epoch) => epoch === 1), "the pending revoke always names the old epoch").toBe(true);
  expect(guardLevels(base.state.events).filter((level) => level === "revoke_lease"), "still exactly one revoke_lease event").toHaveLength(1);
  expect(ports.heldLeaseEpoch(GOAL) ?? 0, "a strictly higher epoch is held").toBeGreaterThan(1);
  await ports.releaseLeases().catch(() => undefined);
}, 15_000);

it("R40-05b a commit_unknown revoke_lease append still records and completes the self-revoke", async () => {
  const base = r7Store({
    events: [received("commit unknown revoke"), ...GUARD_PREFIX],
    cursor: 5,
    goalsToAdvance: [GOAL],
  });
  let revokeAttempts = 0;
  const revokedEpochs: number[] = [];
  const store = guardAppendStore({
    ...base,
    revokeLease(goal: string, holder: string, epoch: number) {
      revokeAttempts += 1;
      revokedEpochs.push(epoch);
      return base.revokeLease(goal, holder, epoch);
    },
  } as never, "revoke_lease", "commit_unknown");
  const ports = portsOver(store, stopMachine({ level: "revoke_lease" }));
  await seedGuardedGoal(ports);
  expect(revokeAttempts, "the lost receipt still starts the self-revoke").toBeGreaterThanOrEqual(1);
  expect(revokedEpochs.every((epoch) => epoch === 1), "the old epoch is the one revoked").toBe(true);
  expect(guardLevels(base.state.events).filter((level) => level === "revoke_lease"), "exactly one revoke_lease event").toHaveLength(1);
  expect(ports.heldLeaseEpoch(GOAL) ?? 0, "the host holds a higher epoch afterwards").toBeGreaterThan(1);
  await ports.releaseLeases().catch(() => undefined);
}, 10_000);

// ---------------------------------------------------------------------------
// R40-06: shutdown waits for the underlying C2 transaction, not just the race.
// ---------------------------------------------------------------------------

it("R40-06a a timed-out kill advance blocks dispose until its underlying withGoalTx settles", async () => {
  const killId = "k_01ARZ3NDEKTSV4RRFFQ69G5R42";
  const base = r7Store({
    events: [received("late kill tx"), operatorKill(2, killId)],
    cursor: 0,
    goal: { kill_requested: true },
    killPending: [{ goal_id: GOAL, kill_id: killId }],
    takeoverEpoch: 3,
  });
  let calls = 0;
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
      calls += 1;
      if (calls >= 2) return hung.then(() => base.withGoalTx(goal, lease, run, signal));
      return base.withGoalTx(goal, lease, run, signal);
    },
    async dispose() { disposed = true; },
  };
  const ports = portsOver(store, killDomain());
  await ports.advance(GOAL, 1, killId).catch(() => undefined);
  await sleep(80);
  const released = ports.releaseLeases().then(() => "ok" as const, (error: unknown) => error);
  const outcome = await Promise.race([released, sleep(1_400).then(() => "pending" as const)]);
  expect(outcome, "release cannot claim a clean drain while the C2 tx is open").not.toBe("pending");
  expect(outcome).not.toBe("ok");
  expect(disposed, "the store stays open until the underlying transaction settles").toBe(false);
  releaseTx();
  await flushTicks(20);
}, 10_000);

it("R40-06b an unsettled guard clock transaction blocks dispose after lease release", async () => {
  const base = r7Store({ events: [received("guard clock drain")], cursor: 1, goalsToAdvance: [GOAL] });
  let hang = false;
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
      if (hang) return hung.then(() => base.withGoalTx(goal, lease, run, signal));
      return base.withGoalTx(goal, lease, run, signal);
    },
    async dispose() { disposed = true; },
  };
  const ports = portsOver(store, killDomain());
  ports.renewLease(GOAL);
  await flushTicks(8);
  // A fold must exist for the periodic guard clock refresh to select this Goal.
  await ports.advanceGoal(GOAL);
  await ports.waitAdvances?.();
  hang = true;
  void ports.refreshGuardClock?.();
  await sleep(120);
  const released = ports.releaseLeases().then(() => "ok" as const, (error: unknown) => error);
  const outcome = await Promise.race([released, sleep(1_400).then(() => "pending" as const)]);
  expect(outcome).not.toBe("pending");
  expect(outcome).not.toBe("ok");
  expect(disposed, "the guard clock tx is part of the drain").toBe(false);
  releaseTx();
  await flushTicks(20);
}, 10_000);

// ---------------------------------------------------------------------------
// R40-07: async startup-rejection cleanup shares the startup-signal exit resolution.
// ---------------------------------------------------------------------------

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const HOOK = fileURLToPath(new URL("./r37-main-hook.mjs", import.meta.url));

function hostEnv(extra: Record<string, string | undefined>): Record<string, string | undefined> {
  const tokens = someTokens("r40main");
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

function startMain(scenario: string): RunningMain {
  const dir = mkdtempSync(join(tmpdir(), "c4-r40-"));
  dirs.push(dir);
  const logFile = join(dir, "world.jsonl");
  const harness = join(dir, "harness.json");
  const releaseDispose = join(dir, "release-dispose");
  writeFileSync(harness, JSON.stringify({ runtime_kind: "fake" }));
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

it("R40-07 a first signal during async-rejection cleanup exits 0", async () => {
  const run = startMain("async-rejection");
  await waitForLine(run, "store.dispose.enter", 5_000);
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

it("R40-07 a second signal during async-rejection cleanup exits 130", async () => {
  const run = startMain("async-rejection");
  await waitForLine(run, "store.dispose.enter", 5_000);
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

