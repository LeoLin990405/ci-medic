// R26 rework: bounded late-claim reverify, orphan stop-pull retirement, generation-token ordering,
// dispose fence before scope release, unified bounded resumeKill, and X-3 resource_* ladder neutrality.
import { afterEach, expect, it, vi } from "vitest";
import { buildLiveHostPorts } from "../../../../src/orchestration/application/live-host-ports.js";
import { createOrchestrationHost } from "../../../../src/orchestration/application/host.js";
import { wireTestRegistry, flushTicks } from "./r6-helpers.js";
import { GOAL, KILL, OUTBOX, OUTBOX_B, TASK } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event, type R7Store } from "./r7-store.js";

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason);
});

afterEach(async () => {
  vi.useRealTimers();
  await flushTicks(8);
  expect(unhandled, "no unhandled promise rejection").toEqual([]);
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { globalThis.setTimeout(resolve, ms); });

const event = (goalSeq: number, type: string, payload: Record<string, unknown> = {}): R7Event => ({
  goal_seq: goalSeq,
  type,
  id: r7EventId(goalSeq),
  causation_id: goalSeq === 1 ? null : r7EventId(goalSeq - 1),
  payload,
});

const RECEIVED = () => event(1, "goal.received", { objective: "g", tenant_id: "default" });

function livePorts(store: unknown, holder = "host-r26", extra: Record<string, unknown> = {}) {
  return buildLiveHostPorts(
    {
      store,
      executors: wireTestRegistry(),
      faults: { hit() {}, async pause() {} },
      machine: { rehydrate() { return {}; }, step(_s, _e) { return { state: {}, effects: [] }; }, projection() { return { state: "working", needs_turn: false }; }, emergencyStop() { return []; } },
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p26", system: "s", user: "u" }; } },
      holder,
      timeScale: 0.05,
      ...extra,
    } as never,
    { wake: () => undefined, unsubs: [] },
  );
}

const stopRow = (outbox: string, token: string) => ({
  goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: outbox, claim_token: token, task_id: TASK,
});

// R26-01a (R27-01 shape): a late stop receipt whose assertCommandLive read misses the local verify
// budget but the claim is still valid is retried — never dropped at the first slow read; a claim C2
// no longer honours is rejected. The double emits ONLY the frozen C2 claimed-row shape
// (`claim_expires_at`, never `lease_expires_at`) and keeps its database clock to itself: the store
// has no `nowMs` for the host to read (A1 #1 / A2 #3 at 1dd432c).
it("R26-01a late stop receipts retry a slow C2 fence and reject a claim C2 no longer honours", async () => {
  let reads = 0;
  let stopCall = 0;
  let resolveHung!: (rows: unknown[]) => void;
  const hung = new Promise<unknown[]>((resolve) => { resolveHung = resolve; });
  const completed: string[] = [];
  /** The double's database clock — deliberately far from the host wall clock. */
  const dbNow = Date.parse("2026-01-01T12:00:00.000Z");
  const claimed: Record<string, { state: string; claim_token: string; claim_expires_at: string }> = {
    [OUTBOX]: { state: "running", claim_token: "tok-valid", claim_expires_at: new Date(dbNow + 60_000).toISOString() },
    [OUTBOX_B]: { state: "running", claim_token: "tok-expired", claim_expires_at: new Date(dbNow - 1).toISOString() },
  };
  const attempts: Record<string, number> = {};
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopCall += 1;
      if (stopCall === 1) return hung;
      return Promise.resolve([]);
    },
    getCommand(outboxId: string) {
      return claimed[outboxId] ?? null;
    },
    assertCommandLive(outboxId: string, token: string) {
      reads += 1;
      const attempt = (attempts[outboxId] ?? 0) + 1;
      attempts[outboxId] = attempt;
      if (attempt === 1) return new Promise<unknown>(() => {});
      const row = claimed[outboxId];
      return Promise.resolve({
        live: row !== undefined && row.state === "running" && row.claim_token === token && Date.parse(row.claim_expires_at) > dbNow,
        kill_requested: false,
        goal_terminal: false,
        stop_requested: false,
      });
    },
    completeCommand(_o: string, token: string) {
      completed.push(token);
      return Promise.resolve({ ok: true });
    },
  };
  expect(store, "the store exposes no clock the host could read").not.toHaveProperty("nowMs");
  expect(Object.values(claimed).some((row) => "lease_expires_at" in row), "no non-contract lease field").toBe(false);
  const ports = livePorts(store, "host-r26", { timeScale: 0.05, maxWorkers: 2 });
  expect(ports.claim("stop")).toBeUndefined();
  await sleep(40);
  resolveHung([stopRow(OUTBOX, "tok-valid"), stopRow(OUTBOX_B, "tok-expired")]);
  await flushTicks(8);
  // R28-01: the stop lane verifies within C2's 5s port budget (250ms at timeScale 0.05), so the
  // first read misses its budget — and the retry is issued — only after that budget has passed.
  await sleep(300);
  await flushTicks(20);
  const valid = ports.claim("stop");
  expect(valid?.claim_token, "the valid late receipt is verified after retry, not dropped at the first slow read").toBe("tok-valid");
  expect(ports.claim("stop"), "the claim C2 no longer honours never enters the lane").toBeUndefined();
  await ports.completeCommand(OUTBOX, "tok-valid", []);
  ports.releaseClaim(valid!);
  expect(completed).toEqual(["tok-valid"]);
  expect(reads, "the C2 fence is retried for bounded late verification").toBeGreaterThan(1);
}, 8_000);

// R26-01b: a stale older token may verify first locally, but when the current store token arrives
// the newer receipt replaces the queued older one and executes — the older receipt must not suppress it.
it("R26-01b a newer stop claim token replaces a locally queued older token for the same outbox", async () => {
  let stopCall = 0;
  let resolveFirst!: (rows: unknown[]) => void;
  const first = new Promise<unknown[]>((resolve) => { resolveFirst = resolve; });
  const completed: string[] = [];
  let currentToken = "older";
  let verifyReads = 0;
  // R27-01 shape: the frozen claimed row (`claim_expires_at`) for metadata, C2's fence as the judge,
  // and no host-readable store clock.
  const dbNow = Date.parse("2026-01-01T12:00:00.000Z");
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopCall += 1;
      if (stopCall === 1) return first;
      return Promise.resolve([stopRow(OUTBOX, "current")]);
    },
    getCommand(outboxId: string) {
      return outboxId === OUTBOX
        ? { state: "running", claim_token: currentToken, claim_expires_at: new Date(dbNow + 60_000).toISOString() }
        : null;
    },
    assertCommandLive(outboxId: string, token: string) {
      verifyReads += 1;
      if (verifyReads === 1) return new Promise<unknown>(() => {});
      return Promise.resolve({
        live: outboxId === OUTBOX && currentToken === token,
        kill_requested: false,
        goal_terminal: false,
        stop_requested: false,
      });
    },
    completeCommand(_o: string, token: string) {
      completed.push(token);
      return Promise.resolve({ ok: true });
    },
  };
  const ports = livePorts(store, "host-r26", { timeScale: 0.05, maxWorkers: 2 });
  expect(ports.claim("stop")).toBeUndefined();
  await sleep(40);
  currentToken = "current";
  resolveFirst([stopRow(OUTBOX, "older")]);
  await sleep(40);
  expect(ports.claim("stop")).toBeUndefined();
  await flushTicks(30);
  const cmd = ports.claim("stop");
  expect(cmd?.claim_token, "the newer current token is queued and executed").toBe("current");
  await ports.completeCommand(OUTBOX, "current", []);
  ports.releaseClaim(cmd!);
  expect(completed, "the superseded older token never settles").toEqual(["current"]);
}, 8_000);

// R26-02: two stop-claim promises that never settle must not permanently starve the lane after retirement.
it("R26-02 two permanently unsettled stop claims do not permanently starve healthy stop claiming", async () => {
  let stopCall = 0;
  const completed: string[] = [];
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopCall += 1;
      if (stopCall <= 2) return new Promise<unknown[]>(() => {});
      return Promise.resolve([stopRow(OUTBOX, "tok-recovered")]);
    },
    completeCommand(_o: string, token: string) {
      completed.push(token);
      return Promise.resolve({ ok: true });
    },
  };
  const ports = livePorts(store, "host-r26", { timeScale: 0.05, maxWorkers: 2 });
  expect(ports.claim("stop")).toBeUndefined();
  await sleep(40);
  expect(ports.claim("stop")).toBeUndefined();
  await sleep(40);
  expect(stopCall).toBe(2);
  await sleep(40);
  expect(ports.claim("stop")).toBeUndefined();
  await flushTicks(12);
  const cmd = ports.claim("stop");
  expect(cmd?.claim_token, "a healthy stop claim succeeds after orphan retirement").toBe("tok-recovered");
  await ports.completeCommand(OUTBOX, "tok-recovered", []);
  ports.releaseClaim(cmd!);
  expect(completed).toEqual(["tok-recovered"]);
}, 8_000);

function scopeHost(store: unknown, timeline: string[], registered: { done: boolean }, logs: string[] = []) {
  const registerOnce = (ctx: { scope: { register: (r: unknown) => void } }) => {
    if (registered.done) return;
    registered.done = true;
    ctx.scope.register({ type: "review_scratch", id: "scratch", remove: () => timeline.push("remove:scratch") });
  };
  const registry = wireTestRegistry({
    execute(_cmd: unknown, ctx: { scope: { register: (r: unknown) => void } }) {
      registerOnce(ctx);
      return Promise.resolve({ kind: "complete", drafts: [] });
    },
    recover(_cmd: unknown, _prior: unknown, ctx: { scope: { register: (r: unknown) => void } }) {
      registerOnce(ctx);
      return Promise.resolve({ kind: "complete", drafts: [] });
    },
  } as never);
  const hooks = { wake: () => {}, unsubs: [] as Array<() => void> };
  const ports = buildLiveHostPorts(
    {
      store,
      executors: { get: (kind: string) => registry.create(kind).port },
      faults: { hit() {}, async pause() {} },
      machine: {
        rehydrate() { return {}; },
        step(_s, _e) { return { state: {}, effects: [] }; },
        projection() { return { state: "stopped", needs_turn: false }; },
        emergencyStop() { return []; },
      },
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p26", system: "s", user: "u" }; } },
      holder: "host-r26",
      timeScale: 0.05,
      confirmGone: () => true,
      onExecutorError: (line: string) => logs.push(line),
    } as never,
    hooks,
  );
  const host = createOrchestrationHost(ports);
  hooks.wake = () => host.doorbell();
  return host;
}

const stopClaim = (outbox: string, token: string, extra: Record<string, unknown> = {}) => ({
  goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: outbox, claim_token: token, task_id: TASK, ...extra,
});

// R26-03a: a cross-host rearm after the last persisted command read must defer scope disposal.
it("R26-03a a rearm after the last command read before dispose holds the review copy", async () => {
  const timeline: string[] = [];
  const persisted: Record<string, { state: string; rearm_count: number }> = {
    [OUTBOX]: { state: "done", rearm_count: 0 },
    [OUTBOX_B]: { state: "done", rearm_count: 0 },
  };
  let o1Reads = 0;
  const base = r7Store({
    events: [RECEIVED()],
    cursor: 1,
    goal: { state: "stopped" },
    claims: [[stopClaim(OUTBOX, "tok1"), stopClaim(OUTBOX_B, "tokK")]],
  });
  const store = {
    ...base,
    async getCommand(outboxId: string) {
      if (outboxId === OUTBOX) {
        o1Reads += 1;
        if (o1Reads === 3) persisted[OUTBOX] = { state: "pending", rearm_count: 1 };
      }
      return persisted[outboxId];
    },
  } as unknown as R7Store;
  const host = scopeHost(store, timeline, { done: false });
  host.doorbell();
  await flushTicks(50);
  expect(timeline, "the late rearm before dispose must not remove the review copy").toEqual([]);
  host.closeClaims();
  await flushTicks(8);
}, 8_000);

// R26-03b: the production goal scope factory emits scope.disposed once on genuine disposal.
it("R26-03b the production host emits scope.disposed once on genuine goal scope disposal", async () => {
  const timeline: string[] = [];
  const logs: string[] = [];
  const persisted: Record<string, { state: string; rearm_count: number }> = {
    [OUTBOX]: { state: "done", rearm_count: 0 },
  };
  const base = r7Store({
    events: [RECEIVED()],
    cursor: 1,
    goal: { state: "finished" },
    // R29-03: a NORMAL worker's terminal scope still disposes; only stop scopes are retained.
    claims: [[{ goal_id: GOAL, goalId: GOAL, kind: "start_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok1", task_id: TASK }]],
  });
  const store = { ...base, async getCommand(outboxId: string) { return persisted[outboxId]; } } as unknown as R7Store;
  const host = scopeHost(store, timeline, { done: false }, logs);
  host.doorbell();
  await flushTicks(40);
  expect(timeline).toEqual(["remove:scratch"]);
  expect(logs.filter((line) => line.startsWith("scope.disposed"))).toEqual([`scope.disposed ${GOAL}`]);
  host.closeClaims();
}, 8_000);

// R26-04: late-decision arbitration resumeKill obeys the shared per-kill_id pending cap and timeout.
it("R26-04 arbitration resumeKill respects the shared bounded cancel and per-kill_id cap", async () => {
  let calls = 0;
  const signals: Array<{ aborted?: boolean } | undefined> = [];
  const store = {
    listIncompleteKills: () => [],
    resumeKill(_killId: string, opts?: { signal?: { aborted?: boolean } }) {
      calls += 1;
      signals.push(opts?.signal);
      return new Promise<void>(() => {});
    },
    timeScale: 0.05,
    nowMs: () => Date.parse("2026-01-01T00:00:10.000Z"),
  };
  const ports = livePorts(store, "host-r26", { timeScale: 0.05 });
  const attempts: Promise<unknown>[] = [];
  for (let i = 0; i < 6; i += 1) {
    attempts.push(Promise.resolve(ports.resumeKill(KILL)));
  }
  await Promise.allSettled(attempts);
  await flushTicks(30);
  expect(calls, "overlapping arbitration resumeKill calls stay within RESUME_PENDING_CAP").toBeLessThanOrEqual(3);
  // R28-03: the local wait ends at 50 ms (timeScale 0.05) but the host never cancels the write —
  // C2 owns its per-Goal budget; a connection that ignores abort stays unsettled and capped.
  await sleep(300);
  expect(signals.every((signal) => signal?.aborted === false)).toBe(true);
}, 8_000);

// R26-05 / R30-05: every guard.escalated detector, including L0 resource_*, participates in the one
// runaway ladder per the frozen baseline (H-38 C-2 Option 1); L2/L3 counting stays intact.
it("R26-05 resource_memory terminate counts in the recorded ladder and L2 escalations still count", async () => {
  const { recordedGuardLevelOf, guardLevelIndex } = await import("../../../../src/orchestration/application/advance-view.js");
  const resourceL0 = [
    RECEIVED(),
    event(2, "guard.escalated", { level: "terminate", detector: "resource_memory", task_id: TASK }),
  ];
  expect(recordedGuardLevelOf(resourceL0)).toBe(guardLevelIndex("terminate"));
  const l2 = [
    RECEIVED(),
    event(2, "guard.escalated", { level: "warn", detector: "repeat_tool_signature", task_id: TASK }),
  ];
  expect(recordedGuardLevelOf(l2)).toBe(guardLevelIndex("warn"));
  expect(guardLevelIndex("terminate")).toBeGreaterThan(guardLevelIndex("abort"));
}, 8_000);