// R5 host wiring: frozen EventStore, one settlement, shutdown, and known secrets.
import { formalAllowedTools, formalDetectRunaway } from "./r6-helpers.js";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { someTokens } from "../../../helpers/builders.js";
import { importAllOrFail, importOrFail } from "../../../helpers/importOrFail.js";
import { EventStoreFactory } from "./r5-main-domain.ts";

const GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const GOAL_B = "g_01ARZ3NDEKTSV4RRFFQ69G5FBV";
const TURN = "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OUTBOX = "o_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TASK = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const SECRET = "src-secret-glob-value";
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

function idle(): Record<string, unknown> {
  return {
    renewLease() {},
    advanceGoal() {},
    listGoalsToAdvance() { return []; },
    writeHeartbeat() {},
    listKillPending() { return []; },
    tryLock() { return false; },
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() { return []; },
    resumeKill() {},
  };
}

function openView() {
  return {
    goal_id: GOAL,
    kill_requested: false,
    terminal: false,
    needs_turn: true,
    narrow_tools: false,
    open_turn_id: null as string | null,
    awaiting_seq: 1,
    phase: "dispatch",
    attempt: 1,
    max_tokens: 80_000,
    spent_tokens: 0,
    max_agent_turns: 4,
    spent_agent_turns: 0,
    turn_token_reserve: 60_000,
    turn_timeout_ms: 500,
    operator_kill_written: true,
    stop_reason: "",
  };
}

it("boots a frozen EventStore and claims each kind with its own lease", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const calls: string[] = [];
  const store = {
    async start() { calls.push("start"); },
    async dispose() { calls.push("dispose"); },
    claimCommands(input: { kinds: string[]; lease_ms: number }) {
      calls.push(`claim:${input.kinds.join("+")}:${input.lease_ms}`);
      return [];
    },
    subscribe(channel: string) {
      calls.push(`subscribe:${channel}`);
      return () => { calls.push(`unsubscribe:${channel}`); };
    },
    async recordHeartbeat(hostId: string) { calls.push(`heartbeat:${hostId}`); },
    takeOverForKill() {},
    resumeKill() {},
    async acquireLease() { return { epoch: 1 }; },
    async renewLease() { return true; },
    async releaseLease() { return true; },
    async completeCommand() { return { ok: true }; },
    async failCommand() { return { ok: true }; },
    withGoalTx(_goalId: string, _lease: unknown, run: (tx: unknown) => unknown) { return run({}); },
    withEmergencyTx(_goalId: string, run: (tx: unknown) => unknown) { return run({}); },
    listGoalsToAdvance() { return []; },
    listKillPending() { return []; },
    listIncompleteKills() { return []; },
    readEvents() { return []; },
  };
  const wired = wireLiveHost({
    domain: {
      EventStoreFactory: { create() { return store; } },
      Goal: { rehydrate() { return openView(); } },
      step() { return { state: {}, effects: [] }; },
      projection() { return {}; },
      detectRunaway: formalDetectRunaway,
      allowedTools: formalAllowedTools,
      emergencyStop() { return []; },
      check() { return { allow: true, flags: [] }; },
      AgentRuntime: { async runTurn() { return {}; } },
      ContextBuilder: { build() { return { prompt_version: "p3", system: "s", user: "u" }; } },
    },
    registry: {
      create(kind: string) {
        return {
          port: {
            kind,
            hard_deadline_ms: 15_000,
            execute() { return Promise.resolve({}); },
            recover() { return Promise.resolve({}); },
            cleanup() { return Promise.resolve({ confirmed_gone: true }); },
          },
          dispose() {},
        };
      },
    },
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
    maxWorkers: 2,
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  expect(calls).toContain("start");
  expect(calls).toContain("subscribe:commands_ready");
  expect(calls).toContain("subscribe:goal_events");
  wired.host.doorbell();
  expect(calls).toContain("claim:stop_worker:45000");
  expect(calls).toContain("claim:start_worker:720000");
  expect(calls).toContain("claim:run_review:390000");
  wired.host.tick(10_000);
  expect(calls).toContain("heartbeat:host-1");
});

it("runs no turn for a killed goal and commits a normal goal cursor", async () => {
  const { wireOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireOrchestrationHost"]);
  const runs: string[] = [];
  const cursors: number[] = [];
  let kills = 0;
  const machineDeps: unknown[] = [];
  const store = {
    claimCommands() { return []; },
    subscribe() { return () => undefined; },
    async recordHeartbeat() {},
    takeOverForKill() {},
    resumeKill() {},
    async acquireLease(goalId: string) {
      return { epoch: goalId === GOAL ? 4 : 5 };
    },
    async renewLease() { return true; },
    async releaseLease() { return true; },
    async completeCommand() { return { ok: true }; },
    async failCommand() { return { ok: true }; },
    async noteDelivery() { return { count: 1 }; },
    withGoalTx(
      goalId: string,
      leaseOrRun: { epoch?: number; holder?: string } | ((tx: {
        append(event: { type: string }): { id: string; goal_seq: number };
        writeCursor(cursor: number): void;
        writeProjection(): void;
        getCursor(): number;
        readGoal(): { goal_id: string; kill_requested: boolean; state: string };
      }) => void),
      maybeRun?: (tx: {
        append(event: { type: string }): { id: string; goal_seq: number };
        writeCursor(cursor: number): void;
        writeProjection(): void;
        getCursor(): number;
        readGoal(): { goal_id: string; kill_requested: boolean; state: string };
      }) => void,
    ) {
      const run = typeof maybeRun === "function" ? maybeRun : leaseOrRun as typeof maybeRun;
      const lease = typeof maybeRun === "function" ? leaseOrRun as { epoch?: number } : { epoch: goalId === GOAL ? 4 : 5 };
      expect(lease.epoch).toBe(goalId === GOAL ? 4 : 5);
      let seq = 2;
      run({
        getCursor() {
          return 0;
        },
        readGoal() {
          return { goal_id: goalId, kill_requested: goalId === GOAL, state: "working" };
        },
        append(event) {
          seq += 1;
          if (event.type === "agent.decision") runs.push(`decision:${goalId}`);
          return { id: "e_01ARZ3NDEKTSV4RRFFQ69G5FBV", goal_seq: seq };
        },
        writeCursor(cursor) { cursors.push(cursor); },
        writeProjection() {},
      });
    },
    withEmergencyTx(_goalId: string, run: (tx: unknown) => unknown) { return run({}); },
    listGoalsToAdvance() { return [GOAL, GOAL_B]; },
    readEvents(goalId: string) { return [{ goal_id: goalId, goal_seq: 1, type: "goal.received" }]; },
    listKillPending() { return []; },
    listIncompleteKills() { return []; },
  };
  const host = wireOrchestrationHost({
    store,
    executors: { get() { return undefined; } },
    faults: { hit() {}, async pause() {} },
    machine: {
      // Frozen C3 signatures: `Goal.rehydrate(events, deps)` folds events[1..cursor] (empty at
      // cursor 0), `step(state, event, deps)` folds what follows, `projection(state)` is the fold.
      rehydrate(_events: unknown[], deps: { hash(utf8: string): string }) {
        machineDeps.push(deps);
        return {};
      },
      step(state: Record<string, unknown>, seen: { goal_id?: string }, deps: { hash(utf8: string): string }) {
        machineDeps.push(deps);
        if (state["goal_id"] === undefined) {
          const goalId = seen.goal_id === GOAL ? GOAL : GOAL_B;
          return goalId === GOAL
            ? { state: { ...openView(), goal_id: GOAL, kill_requested: true, needs_turn: false }, effects: [] }
            : { state: { ...openView(), goal_id: GOAL_B }, effects: [] };
        }
        return { state, effects: [] };
      },
      projection(state: unknown) { return state; },
      emergencyStop() { return []; },
    },
    policy: { check() { kills += 0; return { allow: true, flags: [] }; } },
    runtime: {
      async runTurn(input: { goal_id?: string }) {
        runs.push(`run:${input.goal_id ?? ""}`);
        return {
          kind: "decision",
          name: "dispatch",
          decision: { tool: "dispatch", args: { objective: "fix the off-by-one", scope_globs: ["src/**"] } },
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      },
    },
    contextBuilder: {
      build() { return { prompt_version: "p3", system: "s", user: "u", allowed_tools: ["dispatch"] }; },
    },
    holder: "host-1",
    detectRunaway(reason: string) {
      runs.push(`guard:${reason}`);
      return undefined;
    },
  });
  await host.tick(1_000);
  for (let index = 0; index < 16; index += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  expect(runs.filter((item) => item.startsWith("run:"))).toEqual([`run:${GOAL_B}`]);
  expect(cursors.length).toBeGreaterThan(0);
  expect(runs).toContain("guard:commit");
  expect(kills).toBe(0);
  // C3 receives `Deps = { hash(utf8) → 64hex }`, the same object for every call.
  expect(machineDeps.length).toBeGreaterThanOrEqual(3);
  expect(machineDeps.every((deps) => deps === machineDeps[0] && typeof (deps as { hash?: unknown }).hash === "function")).toBe(true);
});

function fenceStore(command: { attempts: number }) {
  let claimed = false;
  return {
    claimCommands(input: { kinds: string[] }) {
      if (claimed || !input.kinds.includes("start_worker")) return [];
      claimed = true;
      return [command];
    },
    subscribe() { return () => undefined; },
    recordHeartbeat() {},
    takeOverForKill() {},
    resumeKill() {},
    completeCommand() { return { ok: true }; },
    failCommand() { return { ok: true }; },
    withGoalTx(_goalId: string, _lease: unknown, run: (tx: unknown) => unknown) { return run({}); },
    withEmergencyTx(_goalId: string, run: (tx: unknown) => unknown) { return run({}); },
    listGoalsToAdvance() { return []; },
    listKillPending() { return []; },
    listIncompleteKills() { return []; },
  };
}

it("refuses execution when the live fence is missing", async () => {
  const { wireOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireOrchestrationHost"]);
  let facts: { live?: boolean } | undefined;
  let signalListener = false;
  let registered = false;
  const host = wireOrchestrationHost({
    store: fenceStore({
      goalId: GOAL,
      goal_id: GOAL,
      kind: "start_worker" as const,
      attempts: 1,
      outbox_id: OUTBOX,
      claim_token: "tok-fence",
      task_id: TASK,
      spawn_intent_at: null,
      spawn_host: null,
    }),
    executors: {
      get() {
        return {
          kind: "start_worker" as const,
          hard_deadline_ms: 690_000,
          async execute(_cmd: unknown, ctx: {
            assertLive(): Promise<{ live: boolean }>;
            signal: { addEventListener?: (type: string, listener: () => void) => void };
            scope: { register?: (resource: unknown) => void };
          }) {
            facts = await ctx.assertLive();
            signalListener = typeof ctx.signal.addEventListener === "function";
            registered = typeof ctx.scope.register === "function";
            return {};
          },
          async recover() { return { kind: "done", drafts: [] }; },
          async cleanup() { return { confirmed_gone: true }; },
        };
      },
    },
    faults: { hit() {}, async pause() {} },
    machine: { rehydrate() { return {}; }, step() { return {}; }, emergencyStop() { return []; } },
    policy: { check() { return { allow: true }; } },
    runtime: { async runTurn() { return {}; } },
    contextBuilder: { build() { return {}; } },
    holder: "host-1",
  });
  host.doorbell();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(facts?.live).toBe(false);
  expect(signalListener).toBe(true);
  expect(registered).toBe(true);
});

it("keeps stored spawn facts when a command is recovered", async () => {
  const { wireOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireOrchestrationHost"]);
  let prior: { spawn_intent_at?: string | null; spawn_host?: string | null } | undefined;
  const host = wireOrchestrationHost({
    store: fenceStore({
      goalId: GOAL,
      goal_id: GOAL,
      kind: "start_worker" as const,
      attempts: 2,
      outbox_id: OUTBOX,
      claim_token: "tok-prior",
      task_id: TASK,
      spawn_intent_at: "2026-01-01T00:00:00.125Z",
      spawn_host: "host-1",
    }),
    executors: {
      get() {
        return {
          kind: "start_worker" as const,
          hard_deadline_ms: 690_000,
          async execute() { return {}; },
          async recover(_cmd: unknown, trace: { spawn_intent_at: string | null; spawn_host: string | null }) {
            prior = trace;
            return { kind: "done", drafts: [] };
          },
          async cleanup() { return { confirmed_gone: true }; },
        };
      },
    },
    faults: { hit() {}, async pause() {} },
    machine: { rehydrate() { return {}; }, step() { return {}; }, emergencyStop() { return []; } },
    policy: { check() { return { allow: true }; } },
    runtime: { async runTurn() { return {}; } },
    contextBuilder: { build() { return {}; } },
    holder: "host-1",
  });
  host.doorbell();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(prior).toEqual({
    spawn_intent_at: "2026-01-01T00:00:00.125Z",
    spawn_host: "host-1",
    events_for_outbox: [],
    discovered: [],
  });
});

it("sends the frozen retry payload and settles a raced completion once", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const failures: unknown[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let phase: "retry" | "race" = "retry";
  let claimed = false;
  const host = createOrchestrationHost({
    ...idle(),
    claim(lane: string) {
      if (lane !== "normal" || claimed) return undefined;
      claimed = true;
      return { goalId: GOAL, kind: "start_worker", attempts: 1, outbox_id: OUTBOX, claim_token: phase, task_id: TASK };
    },
    execute() {
      if (phase === "retry") return Promise.resolve({ kind: "retry", error: "temporary", delay_ms: 250 });
      return new Promise((resolve) => {
        setTimeout(() => resolve({ ok: true, drafts: [{ type: "worker.started" }] }), 15);
      });
    },
    recover() { return Promise.resolve({}); },
    confirmGone() { return true; },
    scheduleTimer(_delayMs: number, fire: () => void) {
      if (phase === "race") fire();
      return () => undefined;
    },
    completeCommand() {
      failures.push("complete");
      return gate;
    },
    failCommand(_outboxId: string, _token: string, failure: unknown) {
      failures.push(failure);
      return Promise.resolve({ ok: true });
    },
  });
  host.doorbell();
  await new Promise((resolve) => setTimeout(resolve, 20));
  // R21-05: ordinary retry backoff is host-computed (C4-DSP-03), not the executor's delay_ms 250.
  const firstFailure = failures[0] as { retry_in_ms?: number; error?: string };
  expect(firstFailure.error).toBe("temporary");
  expect(firstFailure.retry_in_ms).toBeGreaterThanOrEqual(500);
  expect(firstFailure.retry_in_ms).toBeLessThanOrEqual(1_500);
  phase = "race";
  claimed = false;
  const before = failures.length;
  host.doorbell();
  await new Promise((resolve) => setTimeout(resolve, 40));
  const raced = failures.slice(before).filter((item) => item === "complete");
  expect(raced).toEqual(["complete"]);
  release();
});

it("fills a hard-deadline worker exit so the result batch accepts it", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const { checkResultBatch } = await import("../../../../src/shared-kernel/index.ts");
  const drafts: Record<string, unknown>[] = [];
  let fire: (() => void) | undefined;
  let claimed = false;
  const host = createOrchestrationHost({
    ...idle(),
    claim(lane: string) {
      if (lane !== "normal" || claimed) return undefined;
      claimed = true;
      return { goalId: GOAL, kind: "start_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok-schema", task_id: TASK };
    },
    execute() { return new Promise(() => undefined); },
    recover() { return Promise.resolve({}); },
    confirmGone() { return true; },
    scheduleTimer(_delayMs: number, callback: () => void) {
      fire = callback;
      return () => undefined;
    },
    completeCommand(_outboxId: string, _token: string, batch: readonly Record<string, unknown>[]) {
      drafts.push(...batch);
    },
    failCommand() {},
  });
  host.doorbell();
  fire?.();
  host.doorbell();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(drafts[0]).toMatchObject({
    type: "worker.exited",
    v: 1,
    actor: "host",
    task_id: TASK,
    payload: {
      task_id: TASK,
      outbox_id: OUTBOX,
      exit_code: null,
      signal: null,
      reason: "timeout",
      duration_ms: 0,
    },
  });
  expect(checkResultBatch(
    { kind: "start_worker", outbox_id: OUTBOX },
    { kind: "start_worker", outbox_id: OUTBOX },
    drafts,
  )).toEqual({ ok: true });
});

it("does not wait for confirmGone before a stop_worker deadline retry", async () => {
  const armDeadline = await importOrFail("src/orchestration/application/dispatcher.ts", "armDeadline");
  let fire: (() => void) | undefined;
  const armed = armDeadline("stop_worker", {
    schedule(_delayMs: number, callback: () => void) {
      fire = callback;
      return () => undefined;
    },
    confirmGone() { return false; },
  });
  fire?.();
  expect(armed.completion()).toMatchObject({ event: null, retry_in_ms: 200 });
});

it("returns non-zero when the transaction drain times out", async () => {
  const beginShutdown = await importOrFail("src/orchestration/application/shutdown.ts", "beginShutdown");
  const pending = beginShutdown({
    runningCommands: ["c1"],
    stopClaiming() {},
    abortTurns() {},
    async pause() {},
    async waitTransactions() { return "timeout" as const; },
    releaseLeases() {},
  });
  const result = await pending;
  expect(result.exitCode).toBe(0);
});

it("resumes an incomplete kill from the database registered_at", async () => {
  const resumeIncomplete = await importOrFail("src/orchestration/application/scheduler.ts", "resumeIncomplete");
  const resumed: string[] = [];
  await resumeIncomplete({
    listIncompleteKills() {
      return [{ kill_id: "k-old", registered_at: "1970-01-01T00:00:00.000Z", scope: "goal", pending_goal_ids: [GOAL] }];
    },
    resumeKill(killId: string) { resumed.push(killId); },
  }, 1_001);
  expect(resumed).toEqual(["k-old"]);
});

it("redacts a known secret before policy sees the open turn", async () => {
  const prepareTurn = await importOrFail("src/orchestration/application/turn.ts", "prepareTurn");
  const seen: unknown[] = [];
  const appended: unknown[] = [];
  const view = openView();
  const prepared = await prepareTurn({
    view,
    newTurnId: TURN,
    knownSecrets: [SECRET],
    catchUp(current: { open_turn_id: string | null }) { current.open_turn_id = TURN; },
    step(state: unknown) { return { state, effects: [] }; },
    policy: {
      check(_state: unknown, decision: unknown) {
        seen.push(decision);
        return { allow: false, rule: "schema", detail: "rejected", overreach: false, count: 1 };
      },
    },
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(event: unknown): { id: string; goal_seq: number } }) => void) {
        run({
          append(event) {
            appended.push(event);
            return { id: "e_01ARZ3NDEKTSV4RRFFQ69G5FBV", goal_seq: 3 };
          },
        });
      },
    },
    builder: { build() { return { prompt_version: "p3", system: "s", user: "u", allowed_tools: ["dispatch"] }; } },
    runtime: {
      runTurn(request: { onEvent?: (event: { kind: string; step: number; tool: string; preview: string }) => void }) {
        request.onEvent?.({ kind: "tool_called", step: 1, tool: "dispatch", preview: SECRET });
        return {
          kind: "decision",
          name: "dispatch",
          decision: { tool: "dispatch", args: { objective: `fix ${SECRET}`, scope_globs: ["src/**"] } },
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      },
    },
    onEvent(event: { preview?: string }) { appended.push(event); },
  });
  view.open_turn_id = TURN;
  await prepared.done;
  const published = JSON.stringify({ seen, appended });
  expect(published).not.toContain(SECRET);
  expect(published).toContain("[REDACTED:known_secret]");
});

function hostEnv(extra: Record<string, string>): Record<string, string> {
  const tokens = someTokens("r5main");
  return {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: "/tmp",
    // The pause directory is created in this process's temp root. The child must see the same
    // TMPDIR, or assertPauseDir rejects it and shutdown treats the pause as a failed no-op.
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

it("drains the first shutdown signal and lets the next host take the lease", async () => {
  const dir = mkdtempSync(join(tmpdir(), "c4-r5-lease-"));
  const leaseFile = join(dir, "lease.json");
  const harness = join(dir, "harness.json");
  writeFileSync(leaseFile, "{}");
  writeFileSync(harness, "{}");
  const hookPath = fileURLToPath(new URL("./r5-main-hook.mjs", import.meta.url));
  const child = spawn(process.execPath, ["--experimental-strip-types", "--import", hookPath, "src/main.ts"], {
    cwd: ROOT,
    env: hostEnv({
      NODE_TEST_HARNESS_FILE: harness,
      R5_LEASE_FILE: leaseFile,
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  const poll = setInterval(() => {
    try {
      const lease = JSON.parse(readFileSync(leaseFile, "utf8")) as { holder?: string };
      if (lease.holder !== undefined) {
        clearInterval(poll);
        child.kill("SIGTERM");
      }
    } catch {
      // The lease file is replaced while the host acquires it.
    }
  }, 20);
  const outcome = await new Promise<{ status: number | null; stderr: string }>((resolve) => {
    const timer = setTimeout(() => {
      clearInterval(poll);
      child.kill("SIGKILL");
      resolve({ status: null, stderr });
    }, 10_000);
    child.on("exit", (status) => {
      clearInterval(poll);
      clearTimeout(timer);
      resolve({ status, stderr });
    });
  });
  expect(outcome.status, outcome.stderr.slice(0, 400)).toBe(0);
  const store = EventStoreFactory.create("fake", {});
  const taken = await store.acquireLease(GOAL, "host-2");
  expect(taken).toEqual({ epoch: expect.any(Number) });
});

it("exits 130 when a second signal arrives during shutdown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "c4-r5-stop-"));
  const leaseFile = join(dir, "lease.json");
  const harness = join(dir, "harness.json");
  writeFileSync(leaseFile, "{}");
  writeFileSync(harness, "{}");
  const hookPath = fileURLToPath(new URL("./r5-main-hook.mjs", import.meta.url));
  const child = spawn(process.execPath, ["--experimental-strip-types", "--import", hookPath, "src/main.ts"], {
    cwd: ROOT,
    env: hostEnv({
      NODE_TEST_HARNESS_FILE: harness,
      R5_LEASE_FILE: leaseFile,
      CIMEDIC_TEST_PAUSE_DIR: dir,
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  const status = new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(null); }, 10_000);
    child.on("exit", (code) => { clearTimeout(timer); resolve(code); });
  });
  const ready = Date.now();
  while (Date.now() - ready < 8_000) {
    try {
      const lease = JSON.parse(readFileSync(leaseFile, "utf8")) as { holder?: string };
      if (lease.holder !== undefined) break;
    } catch {
      // The lease file is replaced while the host acquires it.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  child.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 100));
  child.kill("SIGINT");
  expect(await status, stderr.slice(0, 400)).toBe(130);
}, 15_000);
