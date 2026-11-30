// R27 rework: C2-fenced late-claim verification under the frozen claimed-row shape, execution-slot
// leases kept apart from queued-token replacement, one native-signal resumeKill boundary that waits
// locally but lets C2 finish its own write budget, shutdown-safe late verification with pre-flight
// read admission and a structured scope.disposed, and the multi-key rearm closing window
// (audits 1dd432c: A1 #1-#5, A2 #1-#6 + Imp #1/#2).
import { formalAllowedTools, formalDetectRunaway, flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { afterEach, expect, it, vi } from "vitest";
import { getEventListeners, once } from "node:events";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { buildLiveHostPorts } from "../../../../src/orchestration/application/live-host-ports.js";
import { createOrchestrationHost, wireLiveHost } from "../../../../src/orchestration/application/host.js";
import { GOAL, GOAL_B, GOAL_C, KILL, OUTBOX, OUTBOX_B, OUTBOX_C, TASK } from "./r7-ids.js";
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

function livePorts(store: unknown, holder = "host-r27", extra: Record<string, unknown> = {}) {
  return buildLiveHostPorts(
    {
      store,
      executors: wireTestRegistry(),
      faults: { hit() {}, async pause() {} },
      machine: { rehydrate() { return {}; }, step(_s, _e) { return { state: {}, effects: [] }; }, projection() { return { state: "working", needs_turn: false }; }, emergencyStop() { return []; } },
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p27", system: "s", user: "u" }; } },
      holder,
      timeScale: 0.05,
      ...extra,
    } as never,
    { wake: () => undefined, unsubs: [] },
  );
}

/** A real host over the live ports: a claimed stop_worker runs through the test executor and settles. */
function stopLaneHost(store: unknown) {
  const registry = wireTestRegistry();
  const hooks = { wake: () => {}, unsubs: [] as Array<() => void> };
  const ports = buildLiveHostPorts(
    {
      store,
      executors: { get: (kind: string) => registry.create(kind).port },
      faults: { hit() {}, async pause() {} },
      machine: {
        rehydrate() { return {}; },
        step(_s, _e) { return { state: {}, effects: [] }; },
        projection() { return { state: "working", needs_turn: false }; },
        emergencyStop() { return []; },
      },
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p27", system: "s", user: "u" }; } },
      holder: "host-r27",
      timeScale: 0.05,
      maxWorkers: 2,
    } as never,
    hooks,
  );
  const host = createOrchestrationHost(ports);
  hooks.wake = () => host.doorbell();
  return { host, ports };
}

const stopRow = (outbox: string, token: string) => ({
  goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: outbox, claim_token: token, task_id: TASK,
});

/**
 * The database clock of the C2 double. It is deliberately NOT the host wall clock: a claim that is
 * live by this clock expires long before the host's `Date.now()`, so any host-clock judgement of
 * `claim_expires_at` rejects a claim C2 still honours (C2-CMD-01: 有效领取 = running AND token AND
 * `claim_expires_at > clock_timestamp()`).
 */
const DB_NOW_MS = Date.parse("2026-01-01T12:00:00.000Z");

/** A claimed command row exactly as the frozen C2 `getCommand` / `claimCommands` shape defines it. */
const claimedRow = (outbox: string, token: string, expiresInMs: number) => ({
  outbox_id: outbox,
  goal_id: GOAL,
  kind: "stop_worker",
  task_id: TASK,
  state: "running",
  claim_token: token,
  claim_expires_at: new Date(DB_NOW_MS + expiresInMs).toISOString(),
  attempts: 1,
  rearm_count: 0,
});

// R27-01a (A1 #1 / A2 #3): a late stop_worker receipt arrives after its pull timed out. The command
// row carries ONLY the frozen C2 fields (`claim_expires_at`, never `lease_expires_at`) and the store
// offers no host-readable clock. C2's `assertCommandLive(outbox_id, token)` is the one judge of the
// claim, under the database clock: the live claim enters the stop lane and EXECUTES through the real
// host; the expired one never does; no row metadata is consulted to decide (C2-CMD-01/07, C4-DSP-01).
it("R27-01a a late valid stop_worker is verified by C2 assertCommandLive under the frozen claimed-row shape and executes", async () => {
  let stopCall = 0;
  let resolveHung!: (rows: unknown[]) => void;
  const hung = new Promise<unknown[]>((resolve) => { resolveHung = resolve; });
  const completed: string[] = [];
  const liveCalls: Array<{ outboxId: string; token: string }> = [];
  const metadataReads: string[] = [];
  const claimed: Record<string, ReturnType<typeof claimedRow>> = {
    [OUTBOX]: claimedRow(OUTBOX, "tok-live", 45_000),
    [OUTBOX_B]: claimedRow(OUTBOX_B, "tok-expired", -1),
  };
  const base = r7Store({ events: [RECEIVED()], cursor: 1, goal: { state: "working" } });
  const store = {
    ...base,
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopCall += 1;
      return stopCall === 1 ? hung : Promise.resolve([]);
    },
    getCommand(outboxId: string) {
      metadataReads.push(outboxId);
      return claimed[outboxId] ?? null;
    },
    assertCommandLive(outboxId: string, token: string) {
      liveCalls.push({ outboxId, token });
      const row = claimed[outboxId];
      const live = row !== undefined && row.state === "running" && row.claim_token === token
        && Date.parse(row.claim_expires_at) > DB_NOW_MS;
      return { live, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async completeCommand(outboxId: string, token: string, drafts: readonly unknown[]) {
      completed.push(token);
      return base.completeCommand(outboxId, token, drafts);
    },
  } as unknown as R7Store;
  expect(store, "the store exposes no clock the host could read").not.toHaveProperty("nowMs");
  expect(claimed[OUTBOX]).toHaveProperty("claim_expires_at");
  expect(claimed[OUTBOX], "the frozen C2 claimed row has no lease_expires_at").not.toHaveProperty("lease_expires_at");
  expect(Date.parse(claimed[OUTBOX]!.claim_expires_at), "the claim is expired by the HOST clock, live by the database clock").toBeLessThan(Date.now());
  const { host, ports } = stopLaneHost(store);
  host.doorbell();
  await sleep(40);
  resolveHung([stopRow(OUTBOX, "tok-live"), stopRow(OUTBOX_B, "tok-expired")]);
  await flushTicks(40);
  await sleep(60);
  await flushTicks(40);
  expect(completed, "the late valid stop_worker executes through the real host stop lane").toEqual(["tok-live"]);
  expect(liveCalls).toEqual(expect.arrayContaining([{ outboxId: OUTBOX, token: "tok-live" }, { outboxId: OUTBOX_B, token: "tok-expired" }]));
  expect(metadataReads, "late verification asks C2's fence, never a row field the host must interpret").toEqual([]);
  expect(ports.runningCount("stop")).toBe(0);
  host.closeClaims();
  await flushTicks(8);
}, 8_000);

// R27-01b: nothing but C2's fence can vouch for a late receipt. A store without `assertCommandLive`
// fails closed (the receipt is dropped; C2 re-claims after the lease), and a fence that fails is
// retried within its bounded budget but is never trusted (C2-CMD-07, C4-DSP-01a[3]).
it("R27-01b a late stop receipt is dropped without the C2 fence and is never accepted on a failing fence", async () => {
  const failingFence = (): Promise<never> => Promise.reject(Object.assign(new Error("store down"), { code: "StoreUnavailable" }));
  for (const fence of [undefined, failingFence] as const) {
    let stopCall = 0;
    let fenceCalls = 0;
    let resolveHung!: (rows: unknown[]) => void;
    const hung = new Promise<unknown[]>((resolve) => { resolveHung = resolve; });
    const completed: string[] = [];
    const store = {
      claimCommands(input: { kinds: readonly string[] }) {
        if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
        stopCall += 1;
        return stopCall === 1 ? hung : Promise.resolve([]);
      },
      ...(fence === undefined ? {} : {
        assertCommandLive() {
          fenceCalls += 1;
          return fence();
        },
      }),
      completeCommand(_o: string, token: string) {
        completed.push(token);
        return Promise.resolve({ ok: true });
      },
    };
    const ports = livePorts(store, "host-r27", { timeScale: 0.05, maxWorkers: 2 });
    expect(ports.claim("stop")).toBeUndefined();
    await sleep(40);
    resolveHung([stopRow(OUTBOX, "tok-live")]);
    await sleep(120);
    await flushTicks(30);
    expect(ports.claim("stop"), "an unverifiable late receipt never enters the stop lane").toBeUndefined();
    expect(completed).toEqual([]);
    expect(ports.runningCount("stop")).toBe(0);
    if (fence !== undefined) expect(fenceCalls, "a failing fence is retried, never trusted").toBeGreaterThan(1);
  }
}, 8_000);

// R27-02 (A1 #2 / A2 #4): the stop lane is full and OUTBOX's OLD token is executing. A newer token
// for the same outbox arrives while the old execution is still in flight; the two receipts settle
// OUT OF ORDER. The older execution must return its own slot — exactly once — so `inflight` comes
// back to 0 and a later full batch claims to the full lane capacity (C4-DSP-01/04/08, C4-KILL-01,
// C2-CMD-01/07).
it("R27-02 a newer token for an outbox whose older token is executing leaks no stop slot: both settle out-of-order and the lane refills to capacity", async () => {
  const OB_D = "o_01ARZ3NDEKTSV4RRFFQ69G5FDV";
  const OB_E = "o_01ARZ3NDEKTSV4RRFFQ69G5FEV";
  const OB_F = "o_01ARZ3NDEKTSV4RRFFQ69G5FFV";
  const OB_G = "o_01ARZ3NDEKTSV4RRFFQ69G5FGV";
  const OB_H = "o_01ARZ3NDEKTSV4RRFFQ69G5FHV";
  let stopCall = 0;
  const completed: string[] = [];
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopCall += 1;
      if (stopCall === 1) return Promise.resolve([stopRow(OUTBOX, "tok-old"), stopRow(OUTBOX_B, "tokB"), stopRow(OUTBOX_C, "tokC"), stopRow(OB_D, "tokD")]);
      // The re-claimed OUTBOX under a NEWER token, while this host still executes tok-old.
      if (stopCall === 2) return Promise.resolve([stopRow(OUTBOX, "tok-new")]);
      if (stopCall === 3) return Promise.resolve([stopRow(OB_E, "tokE"), stopRow(OB_F, "tokF"), stopRow(OB_G, "tokG"), stopRow(OB_H, "tokH")]);
      return Promise.resolve([]);
    },
    assertCommandLive() {
      return Promise.resolve({ live: true, kill_requested: false, goal_terminal: false, stop_requested: false });
    },
    async completeCommand(_o: string, token: string) {
      completed.push(token);
      return { ok: true };
    },
  };
  const ports = livePorts(store, "host-r27", { timeScale: 0.05, maxWorkers: 2 });
  const claimFour = () => {
    expect(ports.claim("stop"), "the pull is issued").toBeUndefined();
    return flushTicks(8).then(() => [ports.claim("stop"), ports.claim("stop"), ports.claim("stop"), ports.claim("stop")]);
  };
  const settle = async (command: { outbox_id?: string; claim_token?: string } | undefined, outbox: string): Promise<void> => {
    await ports.completeCommand(outbox, command?.claim_token ?? "", []);
    ports.releaseClaim(command!);
  };
  // Fill the stop lane (limit max(4, 2 x 2) = 4): OUTBOX's old token is executing.
  const [old, b, c, d] = await claimFour();
  expect([old, b, c, d].map((row) => row?.claim_token)).toEqual(["tok-old", "tokB", "tokC", "tokD"]);
  expect(ports.runningCount("stop")).toBe(4);
  // Another command finishes; the freed slot lets the store hand over OUTBOX under a newer token
  // while tok-old is STILL executing.
  await settle(d, OB_D);
  const [fresh] = await claimFour();
  expect(fresh?.claim_token, "the newer token is queued beside the executing older one").toBe("tok-new");
  expect(ports.runningCount("stop")).toBe(4);
  // Out-of-order settlement: the newer token settles first, then the older one.
  await settle(fresh, OUTBOX);
  await settle(old, OUTBOX);
  ports.releaseClaim(old!);
  expect(ports.runningCount("stop"), "the older execution returns its own slot, exactly once").toBe(2);
  await settle(b, OUTBOX_B);
  await settle(c, OUTBOX_C);
  expect(ports.runningCount("stop"), "inflight returns cleanly to 0").toBe(0);
  // The lane is whole again: a full batch claims to capacity, none parked in overflow.
  const refill = await claimFour();
  expect(refill.map((row) => row?.claim_token), "subsequent full-capacity claims succeed").toEqual(["tokE", "tokF", "tokG", "tokH"]);
  expect(ports.runningCount("stop")).toBe(4);
  for (const [command, outbox] of [[refill[0], OB_E], [refill[1], OB_F], [refill[2], OB_G], [refill[3], OB_H]] as const) {
    await settle(command, outbox);
  }
  expect(ports.runningCount("stop")).toBe(0);
  expect([...completed].sort()).toEqual(["tokB", "tokC", "tokD", "tokE", "tokF", "tokG", "tokH", "tok-new", "tok-old"].sort());
}, 8_000);

// ---- R27-03: one bounded resumeKill boundary, native signal, C2's write budget ----

const TICK_DB_NOW_MS = Date.parse("2026-11-28T12:00:00.000Z");
const KILL_MEMBERS = [GOAL, GOAL_B, GOAL_C];
const invalidSignal = (given: unknown): never => {
  throw Object.assign(new TypeError('The "signal" argument must be an instance of AbortSignal received type ' + typeof given), {
    code: "ERR_INVALID_ARG_TYPE",
  });
};

function liveDomain(store: unknown, projectionState = "working") {
  return {
    EventStoreFactory: { create: () => store },
    Goal: { rehydrate() { return {}; } },
    step(state: unknown) { return { state, effects: [] }; },
    projection() { return { state: projectionState, needs_turn: false, tasks: [] }; },
    detectRunaway: formalDetectRunaway,
    allowedTools: formalAllowedTools,
    emergencyStop() { return []; },
    Policy: { check() { return { allow: true }; } },
    AgentRuntime: { async runTurn() { return {}; } },
    ContextBuilder: { build() { return { prompt_version: "p27", system: "s", user: "u" }; } },
  };
}

// R27-03a (A1 #3 / A2 #1, #5): the PERIODIC scan of a real host resumes a registered multi-member
// kill. The store double is strict exactly like the frozen C2 Postgres adapter: it composes the
// caller's signal with the native `AbortSignal.any()`, which throws ERR_INVALID_ARG_TYPE for anything
// that is not an AbortSignal. The multi-member resume takes longer than the 1 s local wait yet stays
// inside C2's 5 s per-Goal budget (design §4): it must be neither rejected nor cancelled, and commit.
it("R27-03a the periodic scan resumes a multi-member kill through a strict AbortSignal.any store and a >1s write commits inside C2's budget", async () => {
  const strictErrors: string[] = [];
  const signals: AbortSignal[] = [];
  const committed: string[] = [];
  const progressed: string[] = [];
  const steps: string[] = [];
  const base = r7Store({
    incompleteKills: [{ kill_id: KILL, registered_at: "2026-11-28T11:59:58.000Z", pending_goal_ids: KILL_MEMBERS }],
  });
  const store = {
    ...base,
    async resumeKill(killId: string, opts?: { signal?: unknown }) {
      const given = opts?.signal;
      if (!(given instanceof AbortSignal)) {
        strictErrors.push(Object.prototype.toString.call(given));
        invalidSignal(given);
      }
      signals.push(given);
      for (const member of KILL_MEMBERS) {
        // G3: each member's transaction waits for its Goal row lock before it commits. C2's 5s
        // budget is PER Goal transaction, so each member composes a fresh one — never a single
        // whole-call timer that would cancel a legitimate cumulative >5s sweep (R28-03).
        const composed = AbortSignal.any([given, AbortSignal.timeout(5_000)]);
        await sleep(430);
        steps.push(composed.aborted ? "aborted" : "live");
        if (composed.aborted) throw Object.assign(new Error("aborted"), { code: "Aborted" });
        progressed.push(member);
      }
      committed.push(killId);
      return { goal_ids: KILL_MEMBERS };
    },
  } as unknown as R7Store;
  const errorLines: string[] = [];
  const wired = wireLiveHost({
    domain: liveDomain(store),
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
    storeKind: "fake",
    storeConfig: {},
    onExecutorError: (line: string) => errorLines.push(line),
  } as never);
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  // The first tick runs the periodic incomplete-kill scan (C4-KILL-04).
  wired.host.tick(TICK_DB_NOW_MS);
  await sleep(1_600);
  expect(strictErrors, "C2's native AbortSignal.any accepts every signal the host hands over").toEqual([]);
  expect(signals, "exactly one resumeKill write was issued").toHaveLength(1);
  expect(signals[0], "the signal is a genuine AbortSignal").toBeInstanceOf(AbortSignal);
  expect(steps, "the >1s write is never cancelled at the 1s local wait").toEqual(["live", "live", "live"]);
  expect(progressed, "every member's step ran to its commit").toEqual(KILL_MEMBERS);
  expect(committed, "the multi-member resume commits inside C2's 5s budget").toEqual([KILL]);
  expect(errorLines.filter((line) => line.startsWith("kill.resume_failed")), "a committed resume is not a failure").toEqual([]);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
}, 8_000);

// R27-03b: a genuine C2 failure of the resume is reported with its kill_id and reason — a rejection,
// a partial completion and an unknown commit are never swallowed as success (C2-KILL-02 G3/G4,
// C2 store-port.md C2-PORT-02 flags, C4-KILL-04).
it("R27-03b a rejected, partial or commit-unknown resumeKill is reported with its kill_id instead of counting as success", async () => {
  const cases = [
    { reason: "partial", code: "StoreUnavailable", error: Object.assign(new Error("partial"), { code: "StoreUnavailable", partial: true, kill_id: KILL }) },
    { reason: "commit_unknown", code: "StoreUnavailable", error: Object.assign(new Error("unknown"), { code: "StoreUnavailable", commit_unknown: true, kill_id: KILL }) },
    { reason: "rejected", code: "LeaseLost", error: Object.assign(new Error("boom"), { code: "LeaseLost" }) },
  ];
  for (const testCase of cases) {
    const lines: string[] = [];
    const store = { resumeKill: () => Promise.reject(testCase.error) };
    const ports = livePorts(store, "host-r27", { timeScale: 0.05, onExecutorError: (line: string) => lines.push(line) });
    await Promise.all([ports.resumeKill(KILL), ports.resumeKill(KILL)]);
    await flushTicks(8);
    const reported = lines.filter((line) => line.startsWith("kill.resume_failed"));
    expect(reported, `${testCase.reason}: reported exactly once for one write`).toHaveLength(1);
    expect(reported[0]).toContain(KILL);
    expect(reported[0]).toContain(`reason: ${testCase.reason}`);
    expect(reported[0]).toContain(`code: ${testCase.code}`);
  }
  const quiet: string[] = [];
  const committed = livePorts({ resumeKill: () => Promise.resolve({ goal_ids: [] }) }, "host-r27", {
    timeScale: 0.05,
    onExecutorError: (line: string) => quiet.push(line),
  });
  await committed.resumeKill(KILL);
  expect(quiet, "a committed resume reports no failure").toEqual([]);
}, 8_000);

// R27-03c: the combined signal handed to C2 is the native `.signal` — never the `{signal, dispose}`
// wrapper — and `dispose()` detaches the forwarded listener once the write settles. An external
// abort still cancels the write through that signal and is reported as cancelled.
it("R27-03c an external native signal reaches C2 as a native AbortSignal and its forwarded listener is disposed on settlement", async () => {
  for (const abortMidFlight of [false, true]) {
    const seen: Array<{ native: boolean; abortedAtCall: boolean }> = [];
    let strictError: unknown;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const lines: string[] = [];
    const store = {
      resumeKill(_killId: string, opts?: { signal?: unknown }) {
        const given = opts?.signal;
        if (!(given instanceof AbortSignal)) {
          strictError = Object.prototype.toString.call(given);
          return invalidSignal(given);
        }
        const composed = AbortSignal.any([given, AbortSignal.timeout(5_000)]);
        seen.push({ native: true, abortedAtCall: composed.aborted });
        return gate.then(() => {
          if (composed.aborted) throw Object.assign(new Error("aborted"), { code: "Aborted" });
          return { goal_ids: [] };
        });
      },
    };
    const ports = livePorts(store, "host-r27", { timeScale: 0.05, onExecutorError: (line: string) => lines.push(line) });
    const external = new AbortController();
    const pending = ports.resumeKill(KILL, { signal: external.signal });
    await flushTicks(4);
    expect(strictError, "the wrapper object must never reach C2").toBeUndefined();
    expect(seen).toEqual([{ native: true, abortedAtCall: false }]);
    expect(getEventListeners(external.signal, "abort"), "the combined signal listens on the external signal in flight").toHaveLength(1);
    if (abortMidFlight) external.abort();
    release();
    await pending;
    await flushTicks(8);
    expect(getEventListeners(external.signal, "abort"), "dispose() detaches the forwarded listener on settlement").toHaveLength(0);
    const reported = lines.filter((line) => line.startsWith("kill.resume_failed"));
    expect(reported).toEqual(abortMidFlight ? [`kill.resume_failed{kill_id: ${KILL}, reason: cancelled}`] : []);
  }
}, 8_000);

// ---- R27-04: shutdown-safe late verification, pre-flight read admission, structured scope.disposed ----

// R27-04a (A1 #4 / A2 #2): a host closes its claims while late verifications are backlogged AND in
// flight. The pending-verification loop must end with the close instead of re-arming from `finally`
// in a microtask cycle that starves every timer and the second-signal handler. The child pins its
// own loop if the bug is present, so the scenario runs in a child process and the parent judges it.
it("R27-04a a shutdown with backlogged and in-flight late verifications keeps the event loop free: the timer fires and a second signal exits 130 within 500ms", async () => {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", join("tests", "unit", "orchestration", "application", "late-verify-shutdown-child.ts")],
    { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  let signaledAt = 0;
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
    if (signaledAt === 0 && stdout.includes("timer-fired\n")) {
      signaledAt = Date.now();
      child.kill("SIGINT");
    }
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exited = once(child, "exit");
  const outcome = await Promise.race([exited, sleep(3_000).then(() => "alive" as const)]);
  const detail = `stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`;
  if (outcome === "alive") {
    child.kill("SIGKILL");
    await exited;
  }
  expect(stdout, detail).toContain("backlog\n");
  expect(outcome, `the close must not pin the event loop: the timer never fired and SIGINT was not honoured ${detail}`).not.toBe("alive");
  expect(stdout, detail).toContain("timer-fired\n");
  expect(stdout, detail).toContain("second-signal\n");
  expect(signaledAt, detail).toBeGreaterThan(0);
  expect(Date.now() - signaledAt, `second signal to exit ${detail}`).toBeLessThan(500);
  expect(outcome[0], detail).toBe(130);
}, 15_000);

// R27-04b (A2 Imp #1): the concurrency caps count REAL store requests. Late-verification fence reads
// are admitted before they are issued and a slot is returned only when the read settles; claim pulls
// whose connection never settles are capped before another pull is issued, not retired on a timer.
it("R27-04b late-verification reads and unsettled claim pulls are admitted before they are issued and released only on real settlement", async () => {
  // (1) A late batch of 12 against a fence that never answers.
  let resolveHung!: (rows: unknown[]) => void;
  const hung = new Promise<unknown[]>((resolve) => { resolveHung = resolve; });
  let stopCall = 0;
  let fenceReads = 0;
  const late = livePorts({
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopCall += 1;
      return stopCall === 1 ? hung : Promise.resolve([]);
    },
    assertCommandLive() {
      fenceReads += 1;
      return new Promise<never>(() => undefined);
    },
    completeCommand: () => Promise.resolve({ ok: true }),
  });
  expect(late.claim("stop")).toBeUndefined();
  await sleep(40);
  resolveHung(Array.from({ length: 12 }, (_value, index) => stopRow(`o_01ARZ3NDEKTSV4RRFFQ69G5${String(index).padStart(3, "0")}`, "tok-late")));
  await sleep(200);
  expect(fenceReads, "reads are issued").toBeGreaterThan(0);
  expect(fenceReads, "at most LATE_VERIFY_READ_CAP fence reads are outstanding at once").toBeLessThanOrEqual(4);
  // (2) Claim pulls whose connection never settles (it ignores the abort).
  let pulls = 0;
  const resolvers: Array<(rows: unknown[]) => void> = [];
  const stalled = livePorts({
    claimCommands() {
      pulls += 1;
      return new Promise<unknown[]>((resolve) => { resolvers.push(resolve); });
    },
    completeCommand: () => Promise.resolve({ ok: true }),
  });
  expect(stalled.claim("stop")).toBeUndefined();
  // Drive the lane the way a served host's wake does: every poll asks for a refill.
  for (let poll = 0; poll < 42; poll += 1) {
    await sleep(10);
    expect(stalled.claim("stop")).toBeUndefined();
  }
  expect(pulls, "unsettled pulls stay within the hard cap before another is issued").toBeLessThanOrEqual(4);
  expect(pulls, "pulls are issued up to the cap").toBe(4);
  // A REAL settlement returns the slot: the next claim may issue one more pull.
  resolvers[0]?.([]);
  await flushTicks(8);
  expect(stalled.claim("stop")).toBeUndefined();
  await sleep(40);
  expect(pulls, "a settled connection frees one unsettled slot").toBe(5);
}, 8_000);

// R27-04c (A2 Imp #2, C4-DSP-09a): the formal host (`wireLiveHost` with the injected logger) emits
// `scope.disposed` as a structured event carrying `goal_id`, exactly once on genuine disposal — never
// as an `executor.error` detail with the id spliced into a string.
it("R27-04c the formal host logs scope.disposed once as a structured event carrying goal_id, not as an executor.error detail", async () => {
  const timeline: string[] = [];
  const registerOnce = (ctx: { scope: { register: (resource: unknown) => void } }) => {
    ctx.scope.register({ type: "review_scratch", id: "scratch", remove: () => timeline.push("remove:scratch") });
  };
  const registry = wireTestRegistry({
    execute(_cmd: unknown, ctx: { scope: { register: (resource: unknown) => void } }) {
      registerOnce(ctx);
      return Promise.resolve({ kind: "complete", drafts: [] });
    },
    recover(_cmd: unknown, _prior: unknown, ctx: { scope: { register: (resource: unknown) => void } }) {
      registerOnce(ctx);
      return Promise.resolve({ kind: "complete", drafts: [] });
    },
  } as never);
  const base = r7Store({
    events: [RECEIVED()],
    cursor: 1,
    goal: { state: "finished" },
    // R29-03: a NORMAL worker's terminal scope still disposes; only stop scopes are retained.
    claims: [[{ goal_id: GOAL, goalId: GOAL, kind: "start_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok1", task_id: TASK }]],
  });
  const store = { ...base, getCommand: () => ({ state: "done", rearm_count: 0 }) } as unknown as R7Store;
  const logged: Array<{ obj: unknown; msg?: string }> = [];
  const recorder: Record<string, unknown> = {
    info(obj: unknown, msg?: string) { logged.push({ obj, msg }); },
    debug() {},
    warn() {},
    error() {},
    child() { return recorder; },
    async flush() {},
  };
  const errorLines: string[] = [];
  const wired = wireLiveHost({
    domain: liveDomain(store, "finished"),
    registry,
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
    storeKind: "fake",
    storeConfig: {},
    logger: recorder,
    onExecutorError: (line: string) => errorLines.push(line),
  } as never);
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  await flushTicks(60);
  expect(timeline, "the review copy is released once the Goal is terminal and its command done").toEqual(["remove:scratch"]);
  expect(logged.filter((row) => row.msg === "scope.disposed")).toEqual([{ obj: { goal_id: GOAL }, msg: "scope.disposed" }]);
  expect(errorLines.filter((line) => line.startsWith("scope.disposed")), "a disposal is not an executor error").toEqual([]);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
}, 8_000);

// ---- R27-05: the multi-key rearm closing window ----

/** A real host whose stop executor registers one review copy on the Goal scope (once per host). */
function scopeHost(store: unknown, timeline: string[]) {
  let registered = false;
  const registerOnce = (ctx: { scope: { register: (resource: unknown) => void } }) => {
    if (registered) return;
    registered = true;
    ctx.scope.register({ type: "review_scratch", id: "scratch", remove: () => timeline.push("remove:scratch") });
  };
  const registry = wireTestRegistry({
    execute(_cmd: unknown, ctx: { scope: { register: (resource: unknown) => void } }) {
      registerOnce(ctx);
      return Promise.resolve({ kind: "complete", drafts: [] });
    },
    recover(_cmd: unknown, _prior: unknown, ctx: { scope: { register: (resource: unknown) => void } }) {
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
      contextBuilder: { build() { return { prompt_version: "p27", system: "s", user: "u" }; } },
      holder: "host-r27",
      timeScale: 0.05,
      confirmGone: () => true,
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

// R27-05 (A1 #5 / A2 #6): the Goal has two stop keys, A and B. In the LAST verification pass A is
// read `done`, and WHILE B's read of that same pass is still pending another host re-arms A
// (done -> pending, rearm_count + 1). A's `done` is already stale when B answers, yet nothing
// re-reads A: the scope would be disposed on a dead fact and the review copy deleted under the
// rearmed stop. The scope must be retained (C4-DSP-08/09, C2-CMD-08a[rearm, kill-coexists]); R28-04
// keeps the multi-key scope held fail-closed until the atomic C2 fence exists.
it("R27-05 a rearm of stop key A that lands after A's last read and before B's read finishes holds the scope", async () => {
  const timeline: string[] = [];
  const completed: string[] = [];
  const persisted: Record<string, { state: string; rearm_count: number }> = {
    [OUTBOX]: { state: "done", rearm_count: 0 },
    [OUTBOX_B]: { state: "done", rearm_count: 0 },
  };
  let aReads = 0;
  let bReads = 0;
  let aReadsWhenBHeld: number | undefined;
  let releaseB: (() => void) | undefined;
  const reQueue: unknown[][] = [];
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
        aReads += 1;
        return { ...persisted[OUTBOX] };
      }
      bReads += 1;
      if (bReads === 3) {
        // The third (last) pass already answered `done` for A; B's read of that pass is held here.
        aReadsWhenBHeld = aReads;
        await new Promise<void>((resolve) => { releaseB = resolve; });
      }
      return { ...persisted[OUTBOX_B] };
    },
    async claimCommands(input: { kinds: readonly string[]; limit: number }) {
      if (input.kinds[0] === "stop_worker" && reQueue.length > 0) return reQueue.shift()!;
      return base.claimCommands(input);
    },
    async completeCommand(outboxId: string, token: string, drafts: readonly unknown[]) {
      completed.push(token);
      if (outboxId === OUTBOX && token === "tok2") persisted[OUTBOX] = { state: "done", rearm_count: 1 };
      return base.completeCommand(outboxId, token, drafts);
    },
  } as unknown as R7Store;
  const host = scopeHost(store, timeline);
  host.doorbell();
  for (let poll = 0; poll < 60 && releaseB === undefined; poll += 1) await flushTicks(2);
  expect(completed).toEqual(["tok1", "tokK"]);
  expect(releaseB, "B's read of the last pass is pending").toBeDefined();
  expect(aReadsWhenBHeld, "A was already read terminal in the same pass").toBeGreaterThanOrEqual(3);
  expect(persisted[OUTBOX]).toEqual({ state: "done", rearm_count: 0 });
  // Another host re-arms A now — after A's last read answered, before B's read finishes.
  persisted[OUTBOX] = { state: "pending", rearm_count: 1 };
  releaseB!();
  await flushTicks(60);
  expect(timeline, "a rearm inside the closing window must not dispose the scope on A's stale done").toEqual([]);
  // The rearmed command is re-claimed and completes. R28-04: without the C2 atomic multi-key fence
  // the scope is retained fail-closed even afterwards — staggered per-key reads can never prove a
  // single consistent snapshot (Q-C4-C2-REARM-DISPOSE-FENCE).
  reQueue.push([stopClaim(OUTBOX, "tok2", { attempts: 2, rearm_count: 1 })]);
  host.doorbell();
  await flushTicks(60);
  expect(completed).toEqual(["tok1", "tokK", "tok2"]);
  expect(timeline, "the multi-key scope is retained until the atomic C2 fence exists").toEqual([]);
  host.closeClaims();
  await flushTicks(8);
}, 8_000);
