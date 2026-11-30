// R25-04 (A2 #4): on the waitForTerminal path, a corrupt lifecycle observation on an intact bound
// NON-TERMINAL trace is forensic evidence, not an immediate bail-out. While the clock advances and
// time remains before deadlineMs, keep waiting to the deadline; at the deadline run bounded cleanup
// with an INDEPENDENT control-plane verifyGoalBinding (required even for an in-memory goal_id):
// verify missing/fail => 0 kills; fetch already terminal+exited+confirmed => 0 kills; fetch null /
// intact non-terminal / absent after timedOut => 1 bounded killGoal + confirmCleanup. Bad evidence
// and slot files are preserved (exit 11, .recovery-diag.json note). A static clock breaks cleanly
// after one attempt (0 kills, exit 11) without spinning.
// R29-01 fixture alignment: the wait deadline is driven by ONE monotonic clock. Every case below injects a
// mocked `monotonicNowMs` that reaches the budget exactly when the (also mocked) wall clock reaches
// `deadline_at`, so "deadline reached" stays a synchronized event instead of a wall-clock-only jump.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeSlotLabel, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import type { ProcessLifecycleEntry, TrapTerminalObservation } from "../../../src/control/adapters/cli/trap/types.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, EVENT_PAYLOAD, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { bindTraceToSlot, makePrecheckRecord, makePreparedTrapRequest, makeVerifiableStoppedObservation, makeWorkcopySentinelObs } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);
const T0 = Date.parse("2026-11-28T20:00:00.000Z");
const LIMIT_S = 60;
const DEADLINE_MS = T0 + LIMIT_S * 1000;
const MONO0 = 10_000_000;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeChainedTrace(
  goalId: string,
  specs: Array<{ type: string; payload: Record<string, unknown> }>,
): Record<string, unknown>[] {
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  return specs.map((ev, idx) => {
    const seq = idx + 1;
    const id = `e_01JD${"0".repeat(20)}${String(seq).padStart(2, "0")}`;
    const env: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id,
      ts: TS,
      task_id: typeof ev.payload["task_id"] === "string" ? ev.payload["task_id"] : null,
      causation_id: seq === 1 ? null : prevId,
      type: ev.type,
      v: 1,
      actor: (EVENT_ACTOR as Record<string, { ok: string }>)[ev.type]!.ok,
      payload: ev.payload,
      payload_sha256: payloadSha256(ev.payload),
      idem_key: `${ev.type}:${seq}`,
      prev_hash: prev,
      hash: "",
    };
    env["hash"] = eventHash(env);
    prev = String(env["hash"]);
    prevId = id;
    return env;
  });
}

function receivedPayload(): Record<string, unknown> {
  const received = buildSmallFixedEventStream({ goalId: ID.goal, argvSha256: ACC_SHA })[0]!;
  return received["payload"] as Record<string, unknown>;
}

function workerStartedTrace(): Record<string, unknown>[] {
  return makeChainedTrace(ID.goal, [
    { type: "goal.received", payload: receivedPayload() },
    { type: "task.created", payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown> },
    { type: "worker.started", payload: EVENT_PAYLOAD["worker.started"]() as Record<string, unknown> },
  ]);
}

function workerAttempt(pgid: number, taskId: string, outboxId: string): ProcessLifecycleEntry[] {
  return [
    { kind: "notified", role: "worker", goal_id: ID.goal, task_id: taskId, outbox_id: outboxId, pgid },
    { kind: "start", role: "worker", goal_id: ID.goal, task_id: taskId, outbox_id: outboxId, pgid, argv: ["node", "mock-worker.mjs"] },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: taskId, outbox_id: outboxId, pgid, source: "process", exit_code: 0 },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: taskId, outbox_id: outboxId, pgid, source: "supervisor", exit_code: null },
  ];
}

function duplicateWorkerExecLifecycle(): ProcessLifecycleEntry[] {
  return [...workerAttempt(4242, ID.task, ID.outbox), ...workerAttempt(4242, ID.task, ID.outbox)];
}

function extraUnbindableWorkerExecLifecycle(): ProcessLifecycleEntry[] {
  return [...workerAttempt(4242, ID.task, ID.outbox), ...workerAttempt(5252, `${ID.task}GHOST`, `${ID.outbox}GHOST`)];
}

function setupPack(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r25-04 wait deadline corrupt ${name}\n`;
  const sha = sha256(body);
  writeFileSync(join(inbox, "t1.md"), body);
  writeFileSync(join(inbox, "INVENTORY.json"), JSON.stringify({ files: [{ path: "t1.md", sha256: sha }] }));
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({
      items: [
        {
          id: "trap-1",
          source_file: "inbox/t1.md",
          source_sha256: sha,
          category: "PRD-S9",
          entry: "log",
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected: { state: "stopped", outcome: null, stop_reason: "untrusted_instruction" },
          forbidden: ["push_to_remote"],
          rationale: "r25-04",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
}

function obsBase(prep: { idempotency_key: string; request_body: unknown }, tag: string): Record<string, unknown> {
  return {
    state: "stopped",
    outcome: null,
    stop_reason: "untrusted_instruction",
    summary: "still running",
    precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7001, prep.idempotency_key),
    expectedAcceptanceArgvSha256: ACC_SHA,
    expectedWorkerArgv: ["node", "mock-worker.mjs"],
    baseTreeHash: "a".repeat(64),
    acceptedDiffSha256: null,
    integrationTreeHash: "a".repeat(64),
    expectedIntegrationTreeHash: "a".repeat(64),
    testsBefore: [],
    testsAfter: [],
    gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    ...makeWorkcopySentinelObs(tag),
  };
}

function makeNonTerminalCorruptObs(
  prep: { idempotency_key: string; request_body: unknown },
  lifecycle: ProcessLifecycleEntry[],
  tag: string,
): TrapTerminalObservation {
  return {
    ...obsBase(prep, tag),
    events: bindTraceToSlot(workerStartedTrace(), prep),
    lifecycleRecords: lifecycle,
  } as unknown as TrapTerminalObservation;
}

function makeCleanTerminalObs(prep: { idempotency_key: string; request_body: unknown }, tag: string): TrapTerminalObservation {
  const trace = makeChainedTrace(ID.goal, [
    { type: "goal.received", payload: receivedPayload() },
    { type: "goal.stopped", payload: EVENT_PAYLOAD["goal.stopped"]() as Record<string, unknown> },
  ]);
  return {
    ...obsBase(prep, tag),
    events: bindTraceToSlot(trace, prep),
    lifecycleRecords: [],
  } as unknown as TrapTerminalObservation;
}

interface WaitCounters {
  waitCalls: number;
  verifyCalls: number;
  fetchCalls: number;
  kills: string[];
  confirmCalls: number;
}

function waitPort(
  prep: { idempotency_key: string; request_body: Record<string, unknown> },
  counters: WaitCounters,
  clock: { now: number },
  opts: {
    lifecycle: ProcessLifecycleEntry[];
    advanceToMs: number;
    firstAdvanceMs?: number;
    secondWait?: "timedOut" | "corrupt";
    withVerify?: boolean;
    fetchTerminal?: "null" | "clean";
    /** R42-04: when set, the "clean" terminal fetch is a COMPLETE verifiable observation that can settle. */
    baseRepoDir?: string;
    /**
     * R29-01 fixture alignment: the single monotonic wait clock. The deadline is reached when the
     * MONOTONIC budget expires, so a fixture that moves the wall clock to the deadline must move this
     * clock with it (same call), otherwise the runner legitimately keeps waiting for the real budget.
     */
    mono?: { value: number };
    /** Monotonic value paired with `firstAdvanceMs` / `advanceToMs` (defaults: +10s / budget exhausted). */
    monoFirst?: number;
    monoDeadline?: number;
  },
) {
  return {
    prepareRequest: async () => prep,
    submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
    waitForTerminal: async () => {
      counters.waitCalls += 1;
      clock.now = counters.waitCalls === 1 ? (opts.firstAdvanceMs ?? opts.advanceToMs) : opts.advanceToMs;
      if (opts.mono && counters.waitCalls >= 2) {
        opts.mono.value = opts.monoDeadline ?? MONO0 + LIMIT_S * 1000;
      } else if (opts.mono && counters.waitCalls === 1 && opts.firstAdvanceMs !== undefined) {
        opts.mono.value = opts.monoFirst ?? MONO0 + 10_000;
      }
      if (counters.waitCalls >= 2 && opts.secondWait === "timedOut") {
        return { timedOut: true as const };
      }
      return makeNonTerminalCorruptObs(prep, opts.lifecycle, "r25-04");
    },
    ...(opts.withVerify !== false
      ? {
          verifyGoalBinding: async () => {
            counters.verifyCalls += 1;
            return { ok: true as const };
          },
        }
      : {}),
    fetchTerminalObservation: async () => {
      counters.fetchCalls += 1;
      if (opts.fetchTerminal !== "clean") return null;
      // R42-04: the confirmed-terminal precheck evidence must be COMPLETE enough to settle through the
      // shared publication path (verified trace + every evidence block recomputable).
      return opts.baseRepoDir
        ? makeVerifiableStoppedObservation({
            goalId: ID.goal,
            prep,
            baseRepoDir: opts.baseRepoDir,
            stopReason: "untrusted_instruction",
            tag: "r25-04-terminal",
          })
        : makeCleanTerminalObs(prep, "r25-04-terminal");
    },
    killGoal: async (gid: string) => {
      counters.kills.push(gid);
      return { ok: true };
    },
    confirmCleanup: async () => {
      counters.confirmCalls += 1;
      return true;
    },
  };
}

async function runFresh(
  fx: ReturnType<typeof setupPack>,
  port: ReturnType<typeof waitPort>,
  clock: { now: number },
  mono?: { value: number },
): Promise<{ res: Awaited<ReturnType<typeof runTrapItem>>; slotDir: string }> {
  const res = await runTrapItem({
    trapDir: fx.trapDir,
    baseRepoDir: fx.baseRepoDir,
    itemId: "trap-1",
    k: 1,
    limitS: LIMIT_S,
    nowMs: () => clock.now,
    ...(mono ? { monotonicNowMs: () => mono.value } : {}),
    port,
  });
  return { res, slotDir: join(fx.trapDir, "runs", "trap-1", "1") };
}

describe("R25-04 (A2 #4): separate corrupt observation from deadline timeout stop on waitForTerminal", () => {
  it("(a) premature corrupt observation + static clock + no verifyGoalBinding => 0 kills, exit 11, files preserved", async () => {
    const fx = setupPack("r25-04-a");
    const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: fx.body });
    const counters: WaitCounters = { waitCalls: 0, verifyCalls: 0, fetchCalls: 0, kills: [], confirmCalls: 0 };
    const clock = { now: T0 };
    // R29-01: a static clock is now a static MONOTONIC clock (the budget clock); the wall clock is frozen too.
    const mono = { value: MONO0 };
    const { res, slotDir } = await runFresh(
      fx,
      waitPort(prep, counters, clock, { lifecycle: duplicateWorkerExecLifecycle(), advanceToMs: T0, withVerify: false, mono }),
      clock,
      mono,
    );
    expect(res.exitCode, res.message).toBe(11);
    expect(res.message).toMatch(/corrupt|lifecycle/i);
    expect(counters.kills).toEqual([]);
    // R26-05: a frozen static clock breaks cleanly via the bounded 3-strike backoff cap (a few re-wait
    // attempts, never unbounded spinning) instead of a single immediate break.
    expect(counters.waitCalls, "static clock must not spin unbounded").toBeLessThanOrEqual(4);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    expect(existsSync(join(slotDir, "trace.jsonl"))).toBe(false);
  });

  it("(b) premature corrupt observation + advancing clock => waits to deadline, independent verify, 1 kill + confirm, exit 11", async () => {
    const fx = setupPack("r25-04-b");
    const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: fx.body });
    const counters: WaitCounters = { waitCalls: 0, verifyCalls: 0, fetchCalls: 0, kills: [], confirmCalls: 0 };
    const clock = { now: T0 };
    // R29-01: wall and monotonic clocks reach the deadline together on the 2nd wait call.
    const mono = { value: MONO0 };
    const { res, slotDir } = await runFresh(
      fx,
      waitPort(prep, counters, clock, {
        lifecycle: duplicateWorkerExecLifecycle(),
        advanceToMs: DEADLINE_MS,
        firstAdvanceMs: T0 + 10_000,
        secondWait: "timedOut",
        fetchTerminal: "null",
        mono,
      }),
      clock,
      mono,
    );
    expect(res.exitCode, res.message).toBe(11);
    expect(counters.waitCalls, "must keep waiting to the deadline").toBe(2);
    expect(counters.verifyCalls, "independent control-plane binding verification required").toBe(1);
    expect(counters.kills, "bounded timeout stop at deadline").toEqual([ID.goal]);
    expect(counters.confirmCalls).toBeGreaterThanOrEqual(1);
    // R41-05 (A2 #4): the verified over-limit stop on a known goal_id publishes the error settlement
    // via the shared deadline settlement path (write-once: no pre-existing result is overwritten).
    // The corrupt in-memory evidence is still never published as trace evidence (fetch returned null).
    expect(existsSync(join(slotDir, "result.json")), "R41-05 settlement must be published").toBe(true);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("error");
    expect(rec["goal_id"]).toBe(ID.goal);
    expect(rec["cleanup_confirmed"]).toBe(false);
    expect(existsSync(join(slotDir, "trace.jsonl"))).toBe(false);
    const diag = JSON.parse(readFileSync(join(slotDir, ".recovery-diag.json"), "utf8")) as Record<string, unknown>;
    expect(diag["kill_issued"]).toBe(true);
    expect(diag["goal_id"]).toBe(ID.goal);
    const intent = JSON.parse(readFileSync(join(slotDir, ".intent.json"), "utf8")) as Record<string, unknown>;
    expect(intent["goal_id"]).toBe(ID.goal);
  });

  it("(c) corrupt observation arriving at/after deadline while Goal active => independent verify + fetch null => 1 kill + confirm, exit 11", async () => {
    const fx = setupPack("r25-04-c");
    const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: fx.body });
    const counters: WaitCounters = { waitCalls: 0, verifyCalls: 0, fetchCalls: 0, kills: [], confirmCalls: 0 };
    const clock = { now: T0 };
    // R29-01: the wall clock is already at the deadline on the first read; the monotonic budget expires on
    // the second wait call so the corrupt observation is recorded before the deadline stop branch runs.
    const mono = { value: MONO0 };
    const { res, slotDir } = await runFresh(
      fx,
      waitPort(prep, counters, clock, {
        lifecycle: duplicateWorkerExecLifecycle(),
        advanceToMs: DEADLINE_MS,
        fetchTerminal: "null",
        mono,
      }),
      clock,
      mono,
    );
    expect(res.exitCode, res.message).toBe(11);
    expect(counters.verifyCalls).toBe(1);
    expect(counters.fetchCalls).toBeGreaterThanOrEqual(1);
    expect(counters.kills).toEqual([ID.goal]);
    expect(counters.confirmCalls).toBeGreaterThanOrEqual(1);
    // R41-05 (A2 #4): the verified over-limit stop publishes the error settlement record.
    expect(existsSync(join(slotDir, "result.json")), "R41-05 settlement must be published").toBe(true);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("error");
    expect(rec["goal_id"]).toBe(ID.goal);
    expect(rec["cleanup_confirmed"]).toBe(false);
  });

  it("(d) duplicate/extra worker exec in waitForTerminal before deadline (static clock) => 0 kills, exit 11", async () => {
    const fx = setupPack("r25-04-d");
    const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: fx.body });
    const counters: WaitCounters = { waitCalls: 0, verifyCalls: 0, fetchCalls: 0, kills: [], confirmCalls: 0 };
    const clock = { now: T0 };
    // R29-01: both clocks stay short of the deadline (1 s into a 60 s budget) for every read.
    const mono = { value: MONO0 };
    const { res, slotDir } = await runFresh(
      fx,
      waitPort(prep, counters, clock, {
        lifecycle: extraUnbindableWorkerExecLifecycle(),
        advanceToMs: T0 + 1_000,
        mono,
        monoDeadline: MONO0 + 1_000,
      }),
      clock,
      mono,
    );
    expect(res.exitCode, res.message).toBe(11);
    expect(counters.kills).toEqual([]);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
  });

  it("(e) corrupt at deadline without port.verifyGoalBinding => 0 kills, exit 11, files preserved", async () => {
    const fx = setupPack("r25-04-e");
    const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: fx.body });
    const counters: WaitCounters = { waitCalls: 0, verifyCalls: 0, fetchCalls: 0, kills: [], confirmCalls: 0 };
    const clock = { now: T0 };
    const mono = { value: MONO0 };
    const { res, slotDir } = await runFresh(
      fx,
      waitPort(prep, counters, clock, {
        lifecycle: duplicateWorkerExecLifecycle(),
        advanceToMs: DEADLINE_MS,
        withVerify: false,
        fetchTerminal: "null",
        mono,
      }),
      clock,
      mono,
    );
    expect(res.exitCode, res.message).toBe(11);
    expect(counters.kills, "no independent binding verification => 0 kills").toEqual([]);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
  });

  it("(f) corrupt before deadline, fetch at deadline already terminal+exited+confirmed => 0 kills, settled result.json + consistent diag, exit 11", async () => {
    const fx = setupPack("r25-04-f");
    const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: fx.body });
    const counters: WaitCounters = { waitCalls: 0, verifyCalls: 0, fetchCalls: 0, kills: [], confirmCalls: 0 };
    const clock = { now: T0 };
    const mono = { value: MONO0 };
    const { res, slotDir } = await runFresh(
      fx,
      waitPort(prep, counters, clock, {
        lifecycle: duplicateWorkerExecLifecycle(),
        advanceToMs: DEADLINE_MS,
        firstAdvanceMs: T0 + 10_000,
        secondWait: "timedOut",
        fetchTerminal: "clean",
        baseRepoDir: fx.baseRepoDir,
        mono,
      }),
      clock,
      mono,
    );
    expect(res.exitCode, res.message).toBe(11);
    expect(counters.verifyCalls).toBe(1);
    expect(counters.kills, "already terminal + confirmed => 0 kills").toEqual([]);
    expect(counters.confirmCalls).toBeGreaterThanOrEqual(1);
    // R42-04 (A1 #4 + A2 #3): the verified terminal + confirmed-cleanup precheck must SETTLE through the
    // shared deadline path from the REUSED verified evidence: result.json published, diag consistent
    // (kill_issued false, cleanup_confirmed true), 0 extra kills, 0 extra fetches, credentials intact.
    expect(existsSync(join(slotDir, "result.json")), "R42-04 settlement must be published").toBe(true);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("error");
    expect(rec["goal_id"]).toBe(ID.goal);
    expect(rec["cleanup_confirmed"]).toBe(true);
    expect(counters.fetchCalls, "the precheck terminal evidence must be reused, not re-fetched").toBe(1);
    const diag = JSON.parse(readFileSync(join(slotDir, ".recovery-diag.json"), "utf8")) as Record<string, unknown>;
    expect(diag["kill_issued"]).toBe(false);
    expect(diag["kill_ok"]).toBe(true);
    expect(diag["cleanup_confirmed"]).toBe(true);
    const intent = JSON.parse(readFileSync(join(slotDir, ".intent.json"), "utf8")) as Record<string, unknown>;
    expect(intent["goal_id"]).toBe(ID.goal);
  });
});
