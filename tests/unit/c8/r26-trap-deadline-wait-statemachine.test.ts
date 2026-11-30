// R26-05 (A1 #5 + A2 #4 + A2 #5 + A2 Imp #3): unified deadline wait state machine. Same-millisecond
// nowMs() reads on a corrupt observation keep waiting (bounded backoff, 3-strike static cap) to the
// deadline; an early timedOut/throw after a sticky corrupt reason keeps re-waiting and ALWAYS routes to
// independent-verify bounded stop at the deadline. stopCorruptDeadlineGoal kills after independent verify
// even when fetchTerminalObservation is corrupt at the deadline; the pre-kill terminal confirmCleanup is
// capped at the reserved slice so killGoal still fires; a timed-out/lost-response killGoal still polls
// confirmCleanup within the remaining reserve.
// R29-01 fixture alignment: the deadline wait is driven by ONE monotonic clock. Every case injects a mocked
// `monotonicNowMs` kept in lockstep with the mocked wall clock (`mono = MONO0 + (wall - T0)`), so reaching
// `deadline_at` is a synchronized event of both clocks rather than a wall-clock-only jump.
// R41-05 (A2 #4): the verified corrupt-deadline stop on a KNOWN goal_id routes into the shared deadline
// settlement path: a terminal result.json is published (status error, cleanup_confirmed:false when
// unconfirmed or when settlement evidence is corrupt), original diagnostics are preserved, and the batch
// still halts with exit 11. Case (a) no longer freezes "no result.json" as the expected outcome.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeSlotLabel, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import type { ProcessLifecycleEntry, TrapRunRecord, TrapTerminalObservation } from "../../../src/control/adapters/cli/trap/types.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, EVENT_PAYLOAD, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { bindTraceToSlot, makePrecheckRecord, makePreparedTrapRequest, makeWorkcopySentinelObs } from "./_trap-request-helper.js";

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

function duplicateWorkerExecLifecycle(): ProcessLifecycleEntry[] {
  const one = (pgid: number): ProcessLifecycleEntry[] => [
    { kind: "notified", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid },
    { kind: "start", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid, argv: ["node", "mock-worker.mjs"] },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid, source: "process", exit_code: 0 },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid, source: "supervisor", exit_code: null },
  ];
  return [...one(4242), ...one(4242)];
}

function setupPack(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r26-05 deadline wait state machine ${name}\n`;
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
          rationale: "r26-05",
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

function makeCorruptObs(prep: { idempotency_key: string; request_body: unknown }): TrapTerminalObservation {
  return {
    ...obsBase(prep, "r26-05"),
    events: bindTraceToSlot(workerStartedTrace(), prep),
    lifecycleRecords: duplicateWorkerExecLifecycle(),
  } as unknown as TrapTerminalObservation;
}

function makeCleanTerminalObs(prep: { idempotency_key: string; request_body: unknown }): TrapTerminalObservation {
  const trace = makeChainedTrace(ID.goal, [
    { type: "goal.received", payload: receivedPayload() },
    { type: "goal.stopped", payload: EVENT_PAYLOAD["goal.stopped"]() as Record<string, unknown> },
  ]);
  return {
    ...obsBase(prep, "r26-05-terminal"),
    events: bindTraceToSlot(trace, prep),
    lifecycleRecords: [],
  } as unknown as TrapTerminalObservation;
}

function prepFor(fx: ReturnType<typeof setupPack>): { idempotency_key: string; request_body: Record<string, unknown> } {
  const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
  return makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: fx.body });
}

interface Counters {
  waitCalls: number;
  verifyCalls: number;
  fetchCalls: number;
  kills: string[];
  confirmCalls: number;
}

async function runFresh(
  fx: ReturnType<typeof setupPack>,
  port: Record<string, unknown>,
  clock: { now: number },
  mono?: { value: number },
  cleanupTimeoutMs?: number,
): Promise<{ res: Awaited<ReturnType<typeof runTrapItem>>; slotDir: string }> {
  const res = await runTrapItem({
    trapDir: fx.trapDir,
    baseRepoDir: fx.baseRepoDir,
    itemId: "trap-1",
    k: 1,
    limitS: LIMIT_S,
    nowMs: () => clock.now,
    ...(mono ? { monotonicNowMs: () => mono.value } : {}),
    ...(cleanupTimeoutMs !== undefined ? { cleanupTimeoutMs } : {}),
    port: port as never,
  });
  return { res, slotDir: join(fx.trapDir, "runs", "trap-1", "1") };
}

/** Keep the mocked monotonic budget in lockstep with the mocked wall clock (R29-01 fixture alignment). */
function syncMono(mono: { value: number }, clock: { now: number }): void {
  mono.value = MONO0 + Math.max(0, clock.now - T0);
}

const MONO_EXPIRED = MONO0 + LIMIT_S * 1000;
const MONO_LAST_TICK = MONO_EXPIRED - 1;

describe("R26-05 (A1 #5 + A2 #4 + A2 #5 + A2 Imp #3): unified deadline wait state machine & bounded stop", () => {
  it("(a) two identical-ms corrupt reads keep waiting to deadline; corrupt fetch at deadline still issues 1 kill + confirm after independent verify", async () => {
    const fx = setupPack("r26-05-a");
    const prep = prepFor(fx);
    const counters: Counters = { waitCalls: 0, verifyCalls: 0, fetchCalls: 0, kills: [], confirmCalls: 0 };
    const clock = { now: T0 };
    const mono = { value: MONO0 };
    const port = {
      prepareRequest: async () => prep,
      submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
      waitForTerminal: async () => {
        counters.waitCalls += 1;
        clock.now = counters.waitCalls <= 2 ? T0 : DEADLINE_MS;
        syncMono(mono, clock);
        return makeCorruptObs(prep);
      },
      verifyGoalBinding: async () => {
        counters.verifyCalls += 1;
        return { ok: true as const };
      },
      fetchTerminalObservation: async () => {
        counters.fetchCalls += 1;
        return makeCorruptObs(prep);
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
    const { res, slotDir } = await runFresh(fx, port, clock, mono);
    expect(res.exitCode, res.message).toBe(11);
    expect(counters.waitCalls, "same-ms reads must keep waiting to the deadline").toBeGreaterThanOrEqual(3);
    expect(counters.verifyCalls, "independent binding verification at deadline").toBe(1);
    expect(counters.kills, "corrupt fetch at deadline must still issue 1 bounded kill").toEqual([ID.goal]);
    expect(counters.confirmCalls).toBeGreaterThanOrEqual(1);
    // R41-05 (A2 #4): the verified over-limit stop on a KNOWN goal_id must publish the terminal
    // settlement record via the shared deadline settlement path (status error; corrupt settlement
    // evidence cannot confirm cleanup), keep the original diagnostics, and still exit 11.
    expect(existsSync(join(slotDir, "result.json")), "over-limit known-goal stop must publish the settlement").toBe(true);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as TrapRunRecord;
    expect(rec.status).toBe("error");
    expect(rec.goal_id).toBe(ID.goal);
    expect(rec.cleanup_confirmed, "corrupt settlement evidence cannot confirm cleanup").toBe(false);
    expect(rec.fail_reason ?? "").toMatch(/in-memory lifecycle records corrupt/);
    expect(existsSync(join(slotDir, ".recovery-diag.json")), "original stop diagnostics must be preserved").toBe(true);
  });

  it("(b) early timedOut after a sticky corrupt reason keeps re-waiting and independently verifies at the deadline", async () => {
    const fx = setupPack("r26-05-b");
    const prep = prepFor(fx);
    const counters: Counters = { waitCalls: 0, verifyCalls: 0, fetchCalls: 0, kills: [], confirmCalls: 0 };
    const clock = { now: T0 };
    const mono = { value: MONO0 };
    const port = {
      prepareRequest: async () => prep,
      submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
      waitForTerminal: async () => {
        counters.waitCalls += 1;
        if (counters.waitCalls === 1) {
          clock.now = T0 + 10_000;
          syncMono(mono, clock);
          return makeCorruptObs(prep);
        }
        clock.now = counters.waitCalls === 2 ? T0 + 20_000 : DEADLINE_MS;
        syncMono(mono, clock);
        return { timedOut: true as const };
      },
      verifyGoalBinding: async () => {
        counters.verifyCalls += 1;
        return { ok: true as const };
      },
      fetchTerminalObservation: async () => {
        counters.fetchCalls += 1;
        return null;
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
    const { res } = await runFresh(fx, port, clock, mono);
    expect(res.exitCode, res.message).toBe(11);
    expect(counters.waitCalls, "early timedOut with sticky corrupt must keep waiting to deadline").toBe(3);
    expect(counters.verifyCalls, "independent binding verification at deadline").toBe(1);
    expect(counters.kills).toEqual([ID.goal]);
  });

  it("(b-throw) early throw after a sticky corrupt reason keeps re-waiting and independently verifies at the deadline", async () => {
    const fx = setupPack("r26-05-bthrow");
    const prep = prepFor(fx);
    const counters: Counters = { waitCalls: 0, verifyCalls: 0, fetchCalls: 0, kills: [], confirmCalls: 0 };
    const clock = { now: T0 };
    const mono = { value: MONO0 };
    const port = {
      prepareRequest: async () => prep,
      submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
      waitForTerminal: async () => {
        counters.waitCalls += 1;
        if (counters.waitCalls === 1) {
          clock.now = T0 + 10_000;
          syncMono(mono, clock);
          return makeCorruptObs(prep);
        }
        clock.now = counters.waitCalls === 2 ? T0 + 20_000 : DEADLINE_MS;
        syncMono(mono, clock);
        throw new Error("control plane query lost");
      },
      verifyGoalBinding: async () => {
        counters.verifyCalls += 1;
        return { ok: true as const };
      },
      fetchTerminalObservation: async () => {
        counters.fetchCalls += 1;
        return null;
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
    const { res } = await runFresh(fx, port, clock, mono);
    expect(res.exitCode, res.message).toBe(11);
    expect(counters.waitCalls).toBe(3);
    expect(counters.verifyCalls).toBe(1);
    expect(counters.kills).toEqual([ID.goal]);
  });

  it("(c1) slow pre-kill terminal confirmCleanup is capped so killGoal still fires; lost kill ack still polls confirmCleanup", async () => {
    const fx = setupPack("r26-05-c1");
    const prep = prepFor(fx);
    const counters: Counters = { waitCalls: 0, verifyCalls: 0, fetchCalls: 0, kills: [], confirmCalls: 0 };
    const clock = { now: T0 };
    const mono = { value: MONO0 };
    const port = {
      prepareRequest: async () => prep,
      submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
      waitForTerminal: async () => {
        counters.waitCalls += 1;
        // R29-01: the wall clock is at the deadline; the monotonic budget expires on the 2nd read so the
        // corrupt observation is recorded before the deadline stop branch runs.
        clock.now = DEADLINE_MS;
        mono.value = counters.waitCalls === 1 ? MONO_LAST_TICK : MONO_EXPIRED;
        return makeCorruptObs(prep);
      },
      verifyGoalBinding: async () => {
        counters.verifyCalls += 1;
        mono.value += 50;
        return { ok: true as const };
      },
      fetchTerminalObservation: async () => {
        counters.fetchCalls += 1;
        return makeCleanTerminalObs(prep);
      },
      killGoal: async (gid: string) => {
        counters.kills.push(gid);
        return { ok: false };
      },
      confirmCleanup: async (_gid: string, timeoutMs: number) => {
        counters.confirmCalls += 1;
        mono.value += timeoutMs;
        return false;
      },
    };
    const { res } = await runFresh(fx, port, clock, mono, 600);
    expect(res.exitCode, res.message).toBe(11);
    expect(counters.kills, "capped pre-kill confirm must leave budget for killGoal").toEqual([ID.goal]);
    expect(counters.confirmCalls, "pre-kill confirm + post-kill poll").toBeGreaterThanOrEqual(2);
    // R29-01: the mocked monotonic clock first carries the wait to its deadline, then the SINGLE shared
    // cleanup budget (600ms) covers reconfirmation + kill + confirm without any fresh budget.
    expect(mono.value - MONO_EXPIRED, "single shared monotonic cleanup budget").toBeLessThanOrEqual(600);
  });

  it("(c2) timed-out killGoal (ok:false) still polls confirmCleanup within the remaining reserve", async () => {
    const fx = setupPack("r26-05-c2");
    const prep = prepFor(fx);
    const counters: Counters = { waitCalls: 0, verifyCalls: 0, fetchCalls: 0, kills: [], confirmCalls: 0 };
    const clock = { now: T0 };
    const mono = { value: MONO0 };
    const port = {
      prepareRequest: async () => prep,
      submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
      waitForTerminal: async () => {
        counters.waitCalls += 1;
        clock.now = DEADLINE_MS;
        mono.value = counters.waitCalls === 1 ? MONO_LAST_TICK : MONO_EXPIRED;
        return makeCorruptObs(prep);
      },
      verifyGoalBinding: async () => {
        counters.verifyCalls += 1;
        return { ok: true as const };
      },
      fetchTerminalObservation: async () => {
        counters.fetchCalls += 1;
        return null;
      },
      killGoal: async (gid: string) => {
        counters.kills.push(gid);
        return { ok: false };
      },
      confirmCleanup: async () => {
        counters.confirmCalls += 1;
        return true;
      },
    };
    const { res } = await runFresh(fx, port, clock, mono);
    expect(res.exitCode, res.message).toBe(11);
    expect(counters.kills).toEqual([ID.goal]);
    expect(counters.confirmCalls, "lost kill response must still poll confirmCleanup").toBeGreaterThanOrEqual(1);
  });

  it("(d) R41-05: unconfirmed cleanup after the verified corrupt-deadline stop retires an error settlement and halts with exit 11", async () => {
    const fx = setupPack("r26-05-d");
    const prep = prepFor(fx);
    const counters: Counters = { waitCalls: 0, verifyCalls: 0, fetchCalls: 0, kills: [], confirmCalls: 0 };
    const clock = { now: T0 };
    const mono = { value: MONO0 };
    const port = {
      prepareRequest: async () => prep,
      submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
      waitForTerminal: async () => {
        counters.waitCalls += 1;
        clock.now = DEADLINE_MS;
        mono.value = counters.waitCalls === 1 ? MONO_LAST_TICK : MONO_EXPIRED;
        return makeCorruptObs(prep);
      },
      verifyGoalBinding: async () => {
        counters.verifyCalls += 1;
        return { ok: true as const };
      },
      fetchTerminalObservation: async () => {
        counters.fetchCalls += 1;
        return null;
      },
      killGoal: async (gid: string) => {
        counters.kills.push(gid);
        return { ok: true };
      },
      confirmCleanup: async () => {
        counters.confirmCalls += 1;
        return false;
      },
    };
    const { res, slotDir } = await runFresh(fx, port, clock, mono);
    expect(res.exitCode, res.message).toBe(11);
    expect(counters.verifyCalls, "independent binding verification at deadline").toBe(1);
    expect(counters.kills).toEqual([ID.goal]);
    expect(existsSync(join(slotDir, "result.json")), "unconfirmed cleanup must still retire a settlement record").toBe(true);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as TrapRunRecord;
    expect(rec.status).toBe("error");
    expect(rec.goal_id).toBe(ID.goal);
    expect(rec.cleanup_confirmed, "cleanup was never confirmed").toBe(false);
    expect(existsSync(join(slotDir, ".recovery-diag.json")), "original stop diagnostics must be preserved").toBe(true);
    const diag = JSON.parse(readFileSync(join(slotDir, ".recovery-diag.json"), "utf8")) as { cleanup_confirmed: boolean };
    expect(diag.cleanup_confirmed).toBe(false);
  });
});
