// R30 rework: per-request recovery-probe timeout fact vs slot reclamation (R30-01), independent
// stop-verification accounting (R30-02), beginSpawn/appendCommandEvents shutdown close-gate and
// write drain (R30-03), and bounded recovery for permanently-unsettled resumeKill (R30-04).
// R31-04 withdraws the R30-05 assertion that L0 resource_* warn is a recorded-ladder contract.
import { afterEach, expect, it, vi } from "vitest";
import { buildLiveHostPorts } from "../../../../src/orchestration/application/live-host-ports.js";
import { createOrchestrationHost, serveUntilSignal, wireLiveHost } from "../../../../src/orchestration/application/host.js";
import { boundedResumeKill } from "../../../../src/orchestration/application/scheduler.js";
import { flushTicks, minimalUpstreamDomain, wireTestRegistry } from "./r6-helpers.js";
import { GOAL, KILL, OUTBOX, OUTBOX_B, OUTBOX_C, TASK } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event } from "./r7-store.js";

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

const stopRow = (outbox: string, token: string, extra: Record<string, unknown> = {}) => ({
  goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: outbox, claim_token: token, task_id: TASK, ...extra,
});

/** A real host over the live ports; its doorbell wake loop drives repeated stop pulls to the cap. */
function stopLaneHost(store: unknown, timeScale = 0.05, extra: Record<string, unknown> = {}) {
  const registry = wireTestRegistry();
  const hooks = { wake: () => {}, unsubs: [] as Array<() => void> };
  const ports = buildLiveHostPorts(
    {
      store,
      executors: { get: (kind: string) => registry.create(kind).port },
      faults: { hit() {}, async pause() {} },
      machine: {
        rehydrate() { return {}; },
        step(_s: unknown, _e: unknown) { return { state: {}, effects: [] }; },
        projection() { return { state: "working", needs_turn: false }; },
        emergencyStop() { return []; },
      },
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p30", system: "s", user: "u" }; } },
      holder: "host-r30",
      timeScale,
      maxWorkers: 2,
      ...extra,
    } as never,
    hooks,
  );
  const host = createOrchestrationHost(ports);
  hooks.wake = () => host.doorbell();
  return { host, ports };
}

const wedgeStopLane = (): Promise<void> => new Promise(() => undefined);

const liveFacts = (token: string) => ({
  live: token.length > 0, kill_requested: false, goal_terminal: false, stop_requested: false,
});

// ---- R30-01: separate per-request timeout fact from recovery-probe slot reclamation ----

// R30-01 (A1 #1 + A2 #2): probe A times out, then probe B returns [] and confirms recovery
// (recycling `deadPullSlots`), and only THEN probe A returns a still-valid non-empty stop claim.
// A is no longer the current `stopProbeToken` and its dead-slot token was already recycled, so A's
// valid claim must STILL take the shared assertCommandLive + generation path — never be dropped to
// sit in C2 `running` until lease expiry (C2-CMD-01/07, C4-DSP-01/04, C4-KILL-01/02).
it("R30-01 a stale probe A's valid stop claim is fence-verified and executes after probe B confirmed recovery first", async () => {
  let pulls = 0;
  const completed: string[] = [];
  let fenceReads = 0;
  let resolveA!: (rows: unknown[]) => void;
  const probeA = new Promise<unknown[]>((resolve) => { resolveA = resolve; });
  let resolveB!: (rows: unknown[]) => void;
  const probeB = new Promise<unknown[]>((resolve) => { resolveB = resolve; });
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      pulls += 1;
      if (pulls <= 4) return wedgeStopLane();
      if (pulls === 5) return probeA;
      if (pulls === 6) return probeB;
      return Promise.resolve([]); // recovered pull answers [] cleanly
    },
    assertCommandLive(_outboxId: string, token: string) {
      fenceReads += 1;
      return Promise.resolve({ live: token === "tok-valid", kill_requested: false, goal_terminal: false, stop_requested: false });
    },
    completeCommand(_o: string, token: string) {
      completed.push(token);
      return Promise.resolve({ ok: true });
    },
  };
  const { host } = stopLaneHost(store);
  host.doorbell();
  for (let poll = 0; poll < 30 && pulls < 4; poll += 1) {
    await sleep(10);
    host.doorbell();
  }
  expect(pulls, "the lane is wedged at the hard cap of unsettled pulls").toBe(4);
  // Each recovery probe waits a full unscaled window after the latest abort. Keep doorbelling until
  // that window opens so a late abort during one sleep cannot hide the probe.
  const untilPull = async (want: number): Promise<void> => {
    const deadline = Date.now() + 5_000;
    while (pulls < want && Date.now() < deadline) {
      await sleep(200);
      host.doorbell();
      await flushTicks(2);
    }
  };
  await untilPull(5);
  expect(pulls, "the first recovery boundary issued probe A").toBe(5);
  await untilPull(6);
  expect(pulls, "a bounded probe B starts while timed-out probe A remains unsettled").toBe(6);
  // B settles [] FIRST, confirming recovery and recycling deadPullSlots (including A's token).
  resolveB([]);
  await flushTicks(30);
  await sleep(100);
  // A settles LATE with a still-valid non-empty stop claim.
  resolveA([stopRow(OUTBOX, "tok-valid")]);
  await flushTicks(40);
  await sleep(400);
  expect(fenceReads, "A's late valid claim is fence-verified through assertCommandLive, never dropped").toBeGreaterThan(0);
  expect(completed, "A's valid stop claim verifies and executes").toEqual(["tok-valid"]);
  host.closeClaims();
  await flushTicks(8);
}, 20_000);

// ---- R30-02: independent verification-channel recovery + rejected-read accounting ----

const OUTBOX_D = "o_01ARZ3NDEKTSV4RRFFQ69G5FDV";
const OUTBOX_E = "o_01ARZ3NDEKTSV4RRFFQ69G5FEV";
const OUTBOX_F = "o_01ARZ3NDEKTSV4RRFFQ69G5FFV";
const OUTBOX_G = "o_01ARZ3NDEKTSV4RRFFQ69G5FGV";
const OUTBOX_H = "o_01ARZ3NDEKTSV4RRFFQ69G5FHV";
const OUTBOX_I = "o_01ARZ3NDEKTSV4RRFFQ69G5FIV";

// R30-02a / R31-01 / R32-01 (A1 #2 + A2 #1, revised): four stop assertCommandLive verifications
// hang and hold the normal read cap, while claim pulls keep answering []. A claimCommands success
// is not a verification recovery: it must not refund those unsettled slots. R32 may issue paced
// recovery fences up to the total ceiling of 6; while those also hang the queued stop does not
// execute (C4-DSP-01/07, C4-KILL-02).
it("R30-02a claimCommands [] does not refund hung assertCommandLive slots", async () => {
  let stopPulls = 0;
  const completed: string[] = [];
  let fenceReads = 0;
  let resolveFirst!: (rows: unknown[]) => void;
  const firstPull = new Promise<unknown[]>((resolve) => { resolveFirst = resolve; });
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopPulls += 1;
      if (stopPulls === 1) return firstPull;
      return Promise.resolve([]);
    },
    assertCommandLive() {
      fenceReads += 1;
      return new Promise<never>(() => undefined);
    },
    completeCommand(_o: string, token: string) {
      completed.push(token);
      return Promise.resolve({ ok: true });
    },
  };
  const { host } = stopLaneHost(store);
  host.doorbell();
  await sleep(60);
  resolveFirst([
    stopRow(OUTBOX, "tok-s1"),
    stopRow(OUTBOX_B, "tok-s2"),
    stopRow(OUTBOX_C, "tok-s3"),
    stopRow(OUTBOX_D, "tok-s4"),
    stopRow(OUTBOX_E, "tok-valid"),
  ]);
  await flushTicks(40);
  await sleep(2_600);
  expect(stopPulls, "claim pulls kept answering [] without a pull wedge").toBeGreaterThanOrEqual(2);
  expect(fenceReads, "hung verification reads stay within 4 normal slots plus 2 recovery probes").toBeLessThanOrEqual(6);
  expect(fenceReads, "the stalled reads were issued").toBeGreaterThan(0);
  expect(completed, "claimCommands [] does not free a slot for the queued valid claim").toEqual([]);
  host.closeClaims();
  await flushTicks(8);
}, 15_000);

// R30-02b (A2 Imp #1 + A1 Imp #1): four late receipts' first verification attempts REJECT promptly
// (each rejects after the fence read already returned its slot in `finally`), then their retries stay
// genuinely in flight. A later confirmed backend recovery must not reclaim those already-returned
// slots a second time: with the phantom tokens in `abortedVerifyTokens`, recovery would free the live
// retries' read slots too and the drain would over-issue past `LATE_VERIFY_READ_CAP` (C4-DSP-01/07).
it("R30-02b rejected stop verifications never over-decrement the live in-flight read count", async () => {
  let pulls = 0;
  const completed: string[] = [];
  let concurrent = 0;
  let maxConcurrent = 0;
  const rejectedOnce = new Set<string>();
  const issuedTokens = new Set<string>();
  const liveResolvers = new Map<string, (value: unknown) => void>();
  let moreIssued = false;
  let resolveRejectedRows!: (rows: unknown[]) => void;
  const rejectedPull = new Promise<unknown[]>((resolve) => { resolveRejectedRows = resolve; });
  let resolveMoreRows!: (rows: unknown[]) => void;
  const morePull = new Promise<unknown[]>((resolve) => { resolveMoreRows = resolve; });
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      pulls += 1;
      if (pulls === 1) return rejectedPull;
      if (pulls <= 5) return wedgeStopLane(); // four genuinely-unsettled claim pulls -> pull hard cap
      // R35-02: a [] probe no longer recycles hung ordinary slots, so the further receipts
      // arrive on the recovery probe itself. Their fence reads still wait on the live cap.
      if (!moreIssued) {
        moreIssued = true;
        return morePull;
      }
      return Promise.resolve([]);
    },
    assertCommandLive(_outboxId: string, token: string) {
      issuedTokens.add(token);
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      let read: Promise<unknown>;
      if (token.startsWith("tok-rej") && !rejectedOnce.has(token)) {
        rejectedOnce.add(token);
        read = Promise.reject(Object.assign(new Error("dead"), { code: "StoreUnavailable" }));
      } else {
        // A genuinely live in-flight read for the retried receipts (and any later receipts).
        read = new Promise<unknown>((resolve) => { liveResolvers.set(token, resolve); });
      }
      void read.then(
        () => { concurrent -= 1; },
        () => { concurrent -= 1; },
      );
      return read;
    },
    completeCommand(_o: string, token: string) {
      completed.push(token);
      return Promise.resolve({ ok: true });
    },
  };
  // timeScale 2: the stop verification budget (10s) outlives the 2s recovery boundary by a wide
  // margin, so the retried reads are genuinely live when recovery runs and when we sample the cap;
  // the phantom accounting is what would over-free their slots.
  const { host } = stopLaneHost(store, 2);
  host.doorbell();
  await sleep(600); // pull 1 times out (500ms budget)
  resolveRejectedRows([
    stopRow(OUTBOX, "tok-rej1"),
    stopRow(OUTBOX_B, "tok-rej2"),
    stopRow(OUTBOX_C, "tok-rej3"),
    stopRow(OUTBOX_D, "tok-rej4"),
  ]);
  await flushTicks(40);
  for (let poll = 0; poll < 40 && pulls < 5; poll += 1) {
    await sleep(100);
    host.doorbell();
  }
  expect(pulls, "claim pulls are wedged at the hard cap so a bounded recovery probe is due").toBe(5);
  // Past the recovery boundary the lane's own probe answers [] and confirms backend recovery.
  for (let poll = 0; poll < 40 && pulls < 6; poll += 1) {
    await sleep(200);
    host.doorbell();
  }
  expect(pulls, "a bounded recovery probe ran after the boundary").toBeGreaterThanOrEqual(6);
  // After recovery the lane pulls four further late receipts; their fence reads must wait behind the
  // four genuinely-live retried reads still holding the cap.
  for (let poll = 0; poll < 30 && !moreIssued; poll += 1) {
    await sleep(50);
    host.doorbell();
  }
  expect(moreIssued, "the recovery probe carried the further receipts").toBe(true);
  await sleep(600); // that pull times out (500ms); its receipts arrive late
  resolveMoreRows([
    stopRow(OUTBOX_F, "tok-m1"),
    stopRow(OUTBOX_G, "tok-m2"),
    stopRow(OUTBOX_H, "tok-m3"),
    stopRow(OUTBOX_I, "tok-m4"),
  ]);
  await flushTicks(40);
  // Settle ONE live retried read. Its real settlement wakes the drain: a correct bookkeeping keeps
  // the other three slots taken and issues at most one of the queued receipts; an over-decremented
  // count believes every slot is free and issues all four past the three still-live reads.
  liveResolvers.get("tok-rej1")?.(liveFacts("tok-rej1"));
  await flushTicks(40);
  for (let poll = 0; poll < 15 && !issuedTokens.has("tok-m4"); poll += 1) await sleep(100);
  expect(maxConcurrent, "verification reads never over-issue past the read cap").toBeLessThanOrEqual(4);
  // The remaining genuinely-live retried reads settle valid and execute; their slots were never reclaimed.
  for (const token of ["tok-rej2", "tok-rej3", "tok-rej4"]) liveResolvers.get(token)?.(liveFacts(token));
  await flushTicks(40);
  await sleep(300);
  expect([...completed].sort(), "the live retried stop claims verify and execute").toEqual(
    ["tok-rej1", "tok-rej2", "tok-rej3", "tok-rej4"],
  );
  host.closeClaims();
  await flushTicks(8);
}, 40_000);

// ---- R30-03: beginSpawn/appendCommandEvents in the shutdown close-gate + write drain ----

const RECEIVED: R7Event = {
  goal_seq: 1,
  type: "goal.received",
  id: r7EventId(1),
  causation_id: null,
  payload: {
    source: "api",
    external_ref: "fix-1",
    trigger: "manual",
    objective: "fix the off-by-one",
    target: { origin: "fixture", url: "https://example.invalid/repo.git", ref: "main" },
    acceptance: { argv: "npm test", argv_sha256: "a".repeat(64) },
    budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
    limits_snapshot: { turn_timeout_ms: 5_000, turn_token_reserve: 60_000 },
    worker_kind: "mock",
    sandbox_kind: "worktree",
    flags_snapshot: { small: true },
    evidence: [],
    request_hash: "b".repeat(64),
    mock_output: { mode: "fixed" },
  },
};

const startClaim = (): Record<string, unknown> => ({
  goal_id: GOAL,
  goalId: GOAL,
  kind: "start_worker",
  outbox_id: OUTBOX,
  claim_token: "tok-1",
  attempts: 1,
  task_id: TASK,
});

// R30-03 (A1 #3 + A2 #3): the executor's beginSpawn and appendProgress / appendCommandEvents are real
// C2 write transactions. Through the formal host first-signal entry point, both must be registered in
// the shutdown close-gate and write drain: an in-flight one holds `store.dispose()` and exit 0, and a
// write issued after the gates closed is refused, never committed (C4-SHUT-01/01a, C4-DSP-04,
// C2-CMD-09/10).
it("R30-03 first SIGTERM holds store.dispose for in-flight beginSpawn/appendProgress and refuses post-close writes", async () => {
  let releaseSpawn!: () => void;
  const spawnGate = new Promise<void>((resolve) => { releaseSpawn = resolve; });
  let releaseAppend!: () => void;
  const appendGate = new Promise<void>((resolve) => { releaseAppend = resolve; });
  const writeOrder: string[] = [];
  const base = r7Store({ events: [RECEIVED], claims: [[startClaim()]] });
  const store = {
    ...base,
    async beginSpawn(outboxId = "", token = "") {
      base.calls.spawns.push({ outboxId, token });
      writeOrder.push("beginSpawn:issued");
      await spawnGate;
      writeOrder.push("beginSpawn:settled");
      return { ok: true };
    },
    async appendCommandEvents(outboxId = "", token = "", drafts: readonly unknown[] = []) {
      base.calls.appends.push({ outboxId, token, drafts });
      writeOrder.push("appendProgress:issued");
      await appendGate;
      writeOrder.push("appendProgress:settled");
      return drafts;
    },
    async dispose() {
      writeOrder.push("dispose");
    },
  };
  let ctxRef: {
    beginSpawn(): Promise<{ ok: boolean; reason?: string }>;
    appendProgress(drafts: readonly unknown[]): unknown;
  } | undefined;
  let spawnIssued = false;
  let appendIssued = false;
  const wired = wireLiveHost({
    domain: minimalUpstreamDomain({ create: () => store }),
    registry: wireTestRegistry({
      async execute(_cmd: unknown, ctx: unknown) {
        ctxRef = ctx as typeof ctxRef;
        const spawn = ctxRef!.beginSpawn();
        spawnIssued = true;
        const progress = Promise.resolve(ctxRef!.appendProgress([{ type: "worker.output", text: "x" }]));
        appendIssued = true;
        await Promise.allSettled([spawn, progress]);
        return { kind: "complete", drafts: [] };
      },
    } as never),
    faults: { hit() {}, async pause() {} },
    holder: "host-r30-shutdown",
    maxWorkers: 2,
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) throw new Error(wired.detail);
  await wired.started;
  wired.host.doorbell();
  for (let poll = 0; poll < 40 && !(spawnIssued && appendIssued); poll += 1) await flushTicks(2);
  expect(spawnIssued && appendIssued, "beginSpawn and appendProgress are both in flight").toBe(true);
  expect(writeOrder, "neither write settled before the signal").toEqual(["beginSpawn:issued", "appendProgress:issued"]);
  let fire!: () => void;
  let exitDone = false;
  const exit = serveUntilSignal({
    nodeEnv: "test",
    host: wired.host,
    signals: {
      once(event: "SIGINT" | "SIGTERM", listener: () => void) {
        if (event === "SIGTERM") fire = listener;
      },
    },
  });
  void exit.then(() => { exitDone = true; });
  expect(typeof fire, "the formal host registered its first-signal listener").toBe("function");
  fire();
  await flushTicks(30);
  // The first signal closed the gates: a new spawn intent and a new progress write are refused.
  const refusedSpawn = await Promise.race([
    ctxRef!.beginSpawn(),
    sleep(150).then(() => undefined), // a non-refusing port issues a second write and parks on the gate
  ]);
  expect(refusedSpawn?.ok, "a post-close beginSpawn is refused instead of issued to C2").toBe(false);
  expect(refusedSpawn?.reason, "a post-close beginSpawn uses the frozen not_live reason").toBe("not_live");
  let appendError: { code?: string } | undefined;
  const lateAppend = Promise.resolve()
    .then(() => ctxRef!.appendProgress([{ type: "worker.output", text: "late" }]))
    .then(
      () => { appendError = undefined; },
      (error: unknown) => { appendError = error as { code?: string }; },
    );
  await Promise.race([lateAppend, sleep(150)]);
  expect(appendError?.code, "a post-close appendProgress is refused instead of issued to C2").toBe("LeaseLost");
  expect(writeOrder, "no post-close write reached the store").toEqual(["beginSpawn:issued", "appendProgress:issued"]);
  // The in-flight writes hold the store: no dispose and no exit 0 while they are unconfirmed.
  expect(exitDone, "shutdown does not finish while the two writes are unsettled").toBe(false);
  expect(writeOrder, "the in-flight writes hold store.dispose").not.toContain("dispose");
  releaseSpawn();
  await flushTicks(20);
  expect(writeOrder, "the remaining appendProgress still holds store.dispose").not.toContain("dispose");
  releaseAppend();
  const code = await exit;
  expect(code, "the shutdown exits 0 only after both writes settled").toBe(0);
  expect(writeOrder.at(-1), "store.dispose runs only after every in-flight write settled").toBe("dispose");
  expect(writeOrder.indexOf("dispose")).toBeGreaterThan(writeOrder.indexOf("appendProgress:settled"));
}, 20_000);

// ---- R30-04: bounded recovery for a permanently-unsettled resumeKill ----

const RESUME_DB_NOW = Date.parse("2026-11-29T12:00:00.000Z");

// R30-04 (A1 #4 + A2 #4): `resumeKill` #1 never settles. Past its local wait every later sweep used
// to return `skipped: inflight` forever, even after the transport recovered and C2 still lists the
// kill incomplete. After the bounded staleness/liveness window a fresh sweep re-probes C2's
// authoritative incomplete-kill list; with the kill still incomplete it safely retires the abandoned
// slot (never more than one live write) and resumes the kill — never silent permanent starvation
// (C4-KILL-04, C2-KILL-01/02).
it("R30-04 a permanently-unsettled resumeKill is retired after a bounded C2 re-probe and resumes", async () => {
  let writes = 0;
  let dbNow = RESUME_DB_NOW;
  let resolveAbandoned!: (value: unknown) => void;
  const abandonedWrite = new Promise<unknown>((resolve) => { resolveAbandoned = resolve; });
  const incomplete = [{ kill_id: KILL, registered_at: new Date(RESUME_DB_NOW - 60_000).toISOString(), pending_goal_ids: [GOAL] }];
  const store = {
    timeScale: 0.01, // 10ms local wait, 50ms C2 budget pacing, 150ms bounded staleness window
    nowMs: () => dbNow,
    listIncompleteKills: () => Promise.resolve(incomplete),
    resumeKill() {
      writes += 1;
      if (writes === 1) return abandonedWrite; // never settles: the old attempt is abandoned
      return Promise.resolve({ goal_ids: [GOAL] }); // the recovered connection completes the resume
    },
  };
  const first = boundedResumeKill(store as never, KILL, dbNow);
  dbNow += 20;
  await expect(first, "the first attempt only ends its LOCAL wait as unsettled").resolves.toEqual({ kind: "unsettled" });
  expect(writes, "one underlying write was issued").toBe(1);
  // Past the short retry cooldown but inside the bounded staleness window: coalesce, one live write.
  dbNow = RESUME_DB_NOW + 60;
  await expect(boundedResumeKill(store as never, KILL, dbNow)).resolves.toEqual({ kind: "skipped", reason: "inflight" });
  expect(writes, "the strict one-live-write-per-kill_id cap still holds inside the window").toBe(1);
  // Past the bounded staleness window, C2's authoritative list still shows the kill incomplete:
  // retire the abandoned slot and issue exactly one replacement write that commits.
  dbNow = RESUME_DB_NOW + 300;
  await expect(boundedResumeKill(store as never, KILL, dbNow)).resolves.toEqual({ kind: "committed" });
  expect(writes, "the abandoned slot is replaced by one fresh resume write").toBe(2);
  resolveAbandoned({ goal_ids: [GOAL] });
  await flushTicks(8);
}, 8_000);

// ---- R31-04 (Stage-3 H-43): L0 resource_* warn never climbs the recorded ladder ----

// H-43 / C3-RUN-02a [l0-cross-batch] (amendments-register §2.16 X-3): on the Stage-3 integration
// branch recordedGuardLevelOf excludes L0 resource_* rows, so two L0 resource events split by a
// batch cap or a host restart neither escalate the ladder nor trigger revoke_lease. A resource_*
// detector recorded above L0 is not an L0 event and still counts (R26-05).
it("R31-04 (H-43) L0 resource_* warn stays off the recorded ladder across batch boundaries", async () => {
  const { readFileSync } = await import("node:fs");
  const { recordedGuardLevelOf, guardLevelIndex } = await import("../../../../src/orchestration/application/advance-view.js");
  const plain = [
    event(1, "goal.received", {}),
    event(2, "guard.escalated", { level: "warn", detector: "delivery_count", task_id: TASK }),
  ];
  expect(recordedGuardLevelOf(plain)).toBe(guardLevelIndex("warn"));
  const crossBatch = [
    event(1, "goal.received", {}),
    event(2, "guard.escalated", { level: "warn", detector: "resource_cpu", task_id: TASK }),
    event(3, "agent.turn.started", {}),
    event(4, "guard.escalated", { level: "warn", detector: "resource_memory", task_id: TASK }),
  ];
  expect(recordedGuardLevelOf(crossBatch), "two L0 resource rows across a batch boundary stay off the ladder").toBe(-1);
  const aboveL0 = [
    event(1, "goal.received", {}),
    event(2, "guard.escalated", { level: "terminate", detector: "resource_memory", task_id: TASK }),
  ];
  expect(recordedGuardLevelOf(aboveL0), "a resource row recorded above L0 still counts").toBe(guardLevelIndex("terminate"));
  const advance = readFileSync(new URL("../../../../src/orchestration/application/advance-view.ts", import.meta.url), "utf8");
  const live = readFileSync(new URL("../../../../src/orchestration/application/live-host-ports.ts", import.meta.url), "utf8");
  const turn = readFileSync(new URL("../../../../src/orchestration/application/turn.ts", import.meta.url), "utf8");
  const fnStart = advance.indexOf("export function recordedGuardLevelOf");
  const fnEnd = advance.indexOf("export function causationDepthLimitOf");
  const fn = advance.slice(fnStart, fnEnd);
  expect(fn, "the baseline predicate is guard.escalated").toMatch(/event\.type !== "guard\.escalated"/);
  expect(fn, "H-43 excludes L0 resource_* rows in recordedGuardLevelOf").toMatch(/resource_/);
  expect(live, "live host does not special-case resource_* on the ladder").not.toMatch(/detector\.startsWith\("resource_/);
  expect(turn, "turn open does not special-case resource_* on the ladder").not.toMatch(/detector\.startsWith\("resource_/);
  expect(advance, "H-43 is documented as the Stage-3 X-3 resolution").toMatch(/H-43[\s\S]{0,240}X-3/);
});
