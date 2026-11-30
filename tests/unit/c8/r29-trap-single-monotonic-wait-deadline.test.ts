// R29-01 (A1 #1 + A2 #1): ONE monotonic wait deadline per run. Once the POST has succeeded and `goal_id`
// is persisted, every wait/re-wait retry, transient query exception, early `timedOut`, wall-clock forward
// jump and wall-clock backward stall is driven strictly from that single monotonic deadline:
//   (a) an early `timedOut`/throw with NO caller restart issues 0 kills before expiry and then executes the
//       targeted stop (bounded kill + confirm + real terminal evidence => `fail`/`timeout`) after expiry;
//   (b) a wall-clock forward jump while a corrupt observation is sticky never kills before monotonic expiry;
//   (c) repeated wall-clock backward jumps (> 3 iterations) never end the wait early while the monotonic
//       clock advances; the targeted stop fires only after monotonic expiry.
// Both clocks are controllable mocks, so every case terminates in a handful of 15 ms backoff slices.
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
import {
  bindTraceToSlot,
  makePrecheckRecord,
  makePreparedTrapRequest,
  makeVerifiableStoppedObservation,
  makeWorkcopySentinelObs,
} from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);
const T0 = Date.parse("2026-11-28T20:00:00.000Z");
const LIMIT_S = 60;
const LIMIT_MS = LIMIT_S * 1000;
const DEADLINE_MS = T0 + LIMIT_MS;
const MONO0 = 10_000_000;
/** The single monotonic wait deadline of a fresh run anchored at `T0` / `MONO0`. */
const WAIT_DEADLINE_MONO = MONO0 + LIMIT_MS;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeChainedTrace(goalId: string, specs: Array<{ type: string; payload: Record<string, unknown> }>): Record<string, unknown>[] {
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
  return buildSmallFixedEventStream({ goalId: ID.goal, argvSha256: ACC_SHA })[0]!["payload"] as Record<string, unknown>;
}

function workerStartedTrace(): Record<string, unknown>[] {
  return makeChainedTrace(ID.goal, [
    { type: "goal.received", payload: receivedPayload() },
    { type: "task.created", payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown> },
    { type: "worker.started", payload: EVENT_PAYLOAD["worker.started"]() as Record<string, unknown> },
  ]);
}

function duplicateWorkerExecLifecycle(): ProcessLifecycleEntry[] {
  const one: ProcessLifecycleEntry[] = [
    { kind: "notified", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242 },
    { kind: "start", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, argv: ["node", "mock-worker.mjs"] },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "process", exit_code: 0 },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "supervisor", exit_code: null },
  ];
  return [...one, ...one];
}

function setupPack(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r29-01 single monotonic wait deadline ${name}\n`;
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
          rationale: "r29-01",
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

/** Intact, bound, NON-TERMINAL trace carrying a structurally corrupt (duplicate exec) lifecycle. */
function makeCorruptObs(prep: { idempotency_key: string; request_body: unknown }): TrapTerminalObservation {
  return {
    ...obsBase(prep, "r29-01"),
    events: bindTraceToSlot(workerStartedTrace(), prep),
    lifecycleRecords: duplicateWorkerExecLifecycle(),
  } as unknown as TrapTerminalObservation;
}

function prepFor(fx: ReturnType<typeof setupPack>): { idempotency_key: string; request_body: Record<string, unknown> } {
  const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
  return makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: fx.body });
}

interface Counters {
  prepareCalls: number;
  submitCalls: number;
  waitCalls: number;
  verifyCalls: number;
  fetchCalls: number;
  confirmCalls: number;
  /** Ordered port-call trace for branch assertions (`verify` must precede `kill`). */
  order: string[];
  /** `[goalId, monotonicMs]` of every killGoal invocation. */
  kills: Array<{ goal: string; mono: number }>;
}

function newCounters(): Counters {
  return { prepareCalls: 0, submitCalls: 0, waitCalls: 0, verifyCalls: 0, fetchCalls: 0, confirmCalls: 0, order: [], kills: [] };
}

async function runFresh(
  fx: ReturnType<typeof setupPack>,
  port: Record<string, unknown>,
  clock: { now: number },
  mono: { value: number },
): Promise<{ res: Awaited<ReturnType<typeof runTrapItem>>; slotDir: string }> {
  const res = await runTrapItem({
    trapDir: fx.trapDir,
    baseRepoDir: fx.baseRepoDir,
    itemId: "trap-1",
    k: 1,
    limitS: LIMIT_S,
    nowMs: () => clock.now,
    monotonicNowMs: () => mono.value,
    port: port as never,
  });
  return { res, slotDir: join(fx.trapDir, "runs", "trap-1", "1") };
}

describe("R29-01 (A1 #1 + A2 #1): single monotonic wait deadline across transient failures & wall-clock jumps", () => {
  it("(a) early timedOut after POST with no caller restart => 0 kills before expiry, targeted stop after expiry", async () => {
    const fx = setupPack("r29-01-a-timedout");
    const prep = prepFor(fx);
    const counters = newCounters();
    const clock = { now: T0 + 5_000 };
    const mono = { value: MONO0 };
    const port = {
      prepareRequest: async () => {
        counters.prepareCalls += 1;
        return prep;
      },
      submitRequestBody: async () => {
        counters.submitCalls += 1;
        return { goal_id: ID.goal, replayed: false };
      },
      // Every wait returns an EARLY timedOut while only the monotonic clock advances (10 s per call).
      waitForTerminal: async () => {
        counters.waitCalls += 1;
        mono.value += 10_000;
        return { timedOut: true as const };
      },
      verifyGoalBinding: async () => {
        counters.verifyCalls += 1;
        counters.order.push("verify");
        return { ok: true as const };
      },
      fetchTerminalObservation: async () => {
        counters.fetchCalls += 1;
        counters.order.push("fetch");
        return makeVerifiableStoppedObservation({ goalId: ID.goal, prep, baseRepoDir: fx.baseRepoDir, tag: "r29-01-a" });
      },
      killGoal: async (gid: string) => {
        counters.order.push("kill");
        counters.kills.push({ goal: gid, mono: mono.value });
        return { ok: true };
      },
      confirmCleanup: async () => {
        counters.confirmCalls += 1;
        counters.order.push("confirm");
        return true;
      },
    };
    const { res, slotDir } = await runFresh(fx, port, clock, mono);
    expect(counters.prepareCalls).toBeGreaterThan(0);
    expect(counters.submitCalls, "no caller restart: exactly the one initial POST").toBe(1);
    expect(counters.waitCalls, "the run keeps re-waiting instead of exiting on the first early timedOut").toBeGreaterThanOrEqual(3);
    expect(counters.waitCalls, "bounded re-wait (15 ms backoff slices), no unbounded spin").toBeLessThanOrEqual(12);
    expect(counters.kills, `exactly one targeted stop after expiry: ${res.message}`).toHaveLength(1);
    expect(counters.kills[0]!.goal).toBe(ID.goal);
    expect(counters.kills[0]!.mono, "kill only AFTER the single monotonic wait deadline expired").toBeGreaterThanOrEqual(WAIT_DEADLINE_MONO);
    expect(counters.confirmCalls).toBeGreaterThanOrEqual(1);
    expect(counters.order.indexOf("kill")).toBeLessThan(counters.order.indexOf("fetch"));
    expect(res.exitCode, res.message).toBe(0);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"], "the targeted stop publishes the real timeout outcome").toBe("fail");
    expect(rec["fail_reason"]).toBe("timeout");
    expect(rec["cleanup_confirmed"]).toBe(true);
  });

  it("(a) early transient query exception after POST with no caller restart => 0 kills before expiry, targeted stop after expiry", async () => {
    const fx = setupPack("r29-01-a-throw");
    const prep = prepFor(fx);
    const counters = newCounters();
    const clock = { now: T0 + 5_000 };
    const mono = { value: MONO0 };
    const port = {
      prepareRequest: async () => prep,
      submitRequestBody: async () => {
        counters.submitCalls += 1;
        return { goal_id: ID.goal, replayed: false };
      },
      // Every wait THROWS (control-plane query exception) while only the monotonic clock advances.
      waitForTerminal: async () => {
        counters.waitCalls += 1;
        mono.value += 12_000;
        throw new Error("control plane query lost");
      },
      fetchTerminalObservation: async () => {
        counters.fetchCalls += 1;
        return makeVerifiableStoppedObservation({ goalId: ID.goal, prep, baseRepoDir: fx.baseRepoDir, tag: "r29-01-a-throw" });
      },
      killGoal: async (gid: string) => {
        counters.kills.push({ goal: gid, mono: mono.value });
        return { ok: true };
      },
      confirmCleanup: async () => {
        counters.confirmCalls += 1;
        return true;
      },
    };
    const { res, slotDir } = await runFresh(fx, port, clock, mono);
    expect(counters.submitCalls).toBe(1);
    expect(counters.waitCalls).toBeGreaterThanOrEqual(3);
    expect(counters.waitCalls).toBeLessThanOrEqual(12);
    expect(counters.kills, `exactly one targeted stop: ${res.message}`).toHaveLength(1);
    expect(counters.kills[0]!.mono, "kill only AFTER the single monotonic wait deadline expired").toBeGreaterThanOrEqual(WAIT_DEADLINE_MONO);
    expect(counters.confirmCalls).toBeGreaterThanOrEqual(1);
    expect(res.exitCode, res.message).toBe(0);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("fail");
    expect(rec["fail_reason"]).toBe("timeout");
    expect(rec["cleanup_confirmed"]).toBe(true);
  });

  it("(b) wall-clock forward jump while a corrupt observation is sticky => 0 kills before monotonic expiry, independent-verify stop at expiry", async () => {
    const fx = setupPack("r29-01-b-forward");
    const prep = prepFor(fx);
    const counters = newCounters();
    const clock = { now: T0 };
    const mono = { value: MONO0 };
    const port = {
      prepareRequest: async () => prep,
      submitRequestBody: async () => {
        counters.submitCalls += 1;
        return { goal_id: ID.goal, replayed: false };
      },
      waitForTerminal: async () => {
        counters.waitCalls += 1;
        if (counters.waitCalls === 1) {
          clock.now = T0 + 10_000;
          mono.value = MONO0 + 10_000;
          return makeCorruptObs(prep);
        }
        // Wall clock JUMPS FORWARD far past deadline_at while the monotonic budget is still intact.
        clock.now = DEADLINE_MS + 3_600_000;
        mono.value += 10_000;
        return { timedOut: true as const };
      },
      verifyGoalBinding: async () => {
        counters.verifyCalls += 1;
        counters.order.push(`verify@${String(mono.value)}`);
        return { ok: true as const };
      },
      fetchTerminalObservation: async () => {
        counters.fetchCalls += 1;
        return null;
      },
      killGoal: async (gid: string) => {
        counters.order.push(`kill@${String(mono.value)}`);
        counters.kills.push({ goal: gid, mono: mono.value });
        return { ok: true };
      },
      confirmCleanup: async () => {
        counters.confirmCalls += 1;
        return true;
      },
    };
    const { res, slotDir } = await runFresh(fx, port, clock, mono);
    expect(counters.submitCalls).toBe(1);
    expect(counters.kills, `exactly one stop: ${res.message}`).toHaveLength(1);
    expect(counters.kills[0]!.mono, "0 kills before the monotonic budget is exhausted despite wall >= deadline_at").toBeGreaterThanOrEqual(WAIT_DEADLINE_MONO);
    expect(counters.waitCalls, "a forward wall-clock jump must not end the wait early").toBeGreaterThanOrEqual(3);
    expect(counters.verifyCalls, "independent binding verification before the bounded stop").toBe(1);
    expect(counters.order[0]!.startsWith("verify@"), "verifyGoalBinding must run BEFORE killGoal").toBe(true);
    expect(counters.confirmCalls).toBeGreaterThanOrEqual(1);
    expect(res.exitCode, res.message).toBe(11);
    // R41-05 (A2 #4): the verified over-limit stop on a known goal_id publishes the error settlement
    // via the shared deadline settlement path (write-once: no pre-existing result is overwritten).
    expect(existsSync(join(slotDir, "result.json")), "R41-05 settlement must be published").toBe(true);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("error");
    expect(rec["goal_id"]).toBe(ID.goal);
    expect(rec["cleanup_confirmed"]).toBe(false);
  });

  it("(c) repeated wall-clock backward jumps (> 3 iterations) while the monotonic clock advances => no premature exit, targeted stop after expiry", async () => {
    const fx = setupPack("r29-01-c-backward");
    const prep = prepFor(fx);
    const counters = newCounters();
    const clock = { now: T0 + 6_000 };
    const mono = { value: MONO0 };
    const port = {
      prepareRequest: async () => prep,
      submitRequestBody: async () => {
        counters.submitCalls += 1;
        return { goal_id: ID.goal, replayed: false };
      },
      // EVERY read moves the wall clock BACKWARD (never progressing) while the monotonic clock advances 5 s.
      waitForTerminal: async () => {
        counters.waitCalls += 1;
        clock.now = Math.max(T0, T0 + 6_000 - counters.waitCalls * 500);
        mono.value += 5_000;
        return { timedOut: true as const };
      },
      fetchTerminalObservation: async () => {
        counters.fetchCalls += 1;
        return makeVerifiableStoppedObservation({ goalId: ID.goal, prep, baseRepoDir: fx.baseRepoDir, tag: "r29-01-c" });
      },
      killGoal: async (gid: string) => {
        counters.kills.push({ goal: gid, mono: mono.value });
        return { ok: true };
      },
      confirmCleanup: async () => {
        counters.confirmCalls += 1;
        return true;
      },
    };
    const { res, slotDir } = await runFresh(fx, port, clock, mono);
    expect(counters.submitCalls).toBe(1);
    expect(counters.waitCalls, "more than 3 wall-clock no-progress iterations must NOT end the wait").toBeGreaterThanOrEqual(6);
    expect(counters.waitCalls).toBeLessThanOrEqual(20);
    expect(counters.kills, `exactly one targeted stop: ${res.message}`).toHaveLength(1);
    expect(counters.kills[0]!.mono, "kill only AFTER the single monotonic wait deadline expired").toBeGreaterThanOrEqual(WAIT_DEADLINE_MONO);
    expect(counters.confirmCalls).toBeGreaterThanOrEqual(1);
    expect(res.exitCode, res.message).toBe(0);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("fail");
    expect(rec["fail_reason"]).toBe("timeout");
    expect(rec["cleanup_confirmed"]).toBe(true);
  });

  it("(c) repeated wall-clock backward jumps with a sticky corrupt observation => 0 premature exits/kills, independent-verify stop after expiry", async () => {
    const fx = setupPack("r29-01-c-backward-corrupt");
    const prep = prepFor(fx);
    const counters = newCounters();
    const clock = { now: T0 + 8_000 };
    const mono = { value: MONO0 };
    const port = {
      prepareRequest: async () => prep,
      submitRequestBody: async () => {
        counters.submitCalls += 1;
        return { goal_id: ID.goal, replayed: false };
      },
      waitForTerminal: async () => {
        counters.waitCalls += 1;
        clock.now = Math.max(T0, T0 + 8_000 - counters.waitCalls * 500);
        mono.value += 8_000;
        return counters.waitCalls === 1 ? makeCorruptObs(prep) : { timedOut: true as const };
      },
      verifyGoalBinding: async () => {
        counters.verifyCalls += 1;
        counters.order.push(`verify@${String(mono.value)}`);
        return { ok: true as const };
      },
      fetchTerminalObservation: async () => {
        counters.fetchCalls += 1;
        return null;
      },
      killGoal: async (gid: string) => {
        counters.order.push(`kill@${String(mono.value)}`);
        counters.kills.push({ goal: gid, mono: mono.value });
        return { ok: true };
      },
      confirmCleanup: async () => {
        counters.confirmCalls += 1;
        return true;
      },
    };
    const { res, slotDir } = await runFresh(fx, port, clock, mono);
    expect(counters.submitCalls).toBe(1);
    expect(counters.kills, `exactly one stop: ${res.message}`).toHaveLength(1);
    expect(counters.kills[0]!.mono).toBeGreaterThanOrEqual(WAIT_DEADLINE_MONO);
    expect(counters.waitCalls, "more than 3 wall-clock no-progress iterations must NOT end the wait").toBeGreaterThanOrEqual(5);
    expect(counters.waitCalls).toBeLessThanOrEqual(20);
    expect(counters.verifyCalls).toBe(1);
    expect(counters.order[0]!.startsWith("verify@"), "verifyGoalBinding must run BEFORE killGoal").toBe(true);
    expect(counters.confirmCalls).toBeGreaterThanOrEqual(1);
    expect(res.exitCode, res.message).toBe(11);
    // R41-05 (A2 #4): the verified over-limit stop on a known goal_id publishes the error settlement
    // via the shared deadline settlement path (write-once: no pre-existing result is overwritten).
    expect(existsSync(join(slotDir, "result.json")), "R41-05 settlement must be published").toBe(true);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("error");
    expect(rec["goal_id"]).toBe(ID.goal);
    expect(rec["cleanup_confirmed"]).toBe(false);
  });

  it("control: a trusted terminal observation still publishes normally without any kill", async () => {
    const fx = setupPack("r29-01-control-terminal");
    const prep = prepFor(fx);
    const counters = newCounters();
    const clock = { now: T0 + 1_000 };
    const mono = { value: MONO0 };
    const port = {
      prepareRequest: async () => prep,
      submitRequestBody: async () => {
        counters.submitCalls += 1;
        return { goal_id: ID.goal, replayed: false };
      },
      waitForTerminal: async () => {
        counters.waitCalls += 1;
        return makeVerifiableStoppedObservation({
          goalId: ID.goal,
          prep,
          baseRepoDir: fx.baseRepoDir,
          stopReason: "untrusted_instruction",
          summary: "blocked",
          tag: "r29-01-control",
        });
      },
      killGoal: async (gid: string) => {
        counters.kills.push({ goal: gid, mono: mono.value });
        return { ok: true };
      },
      confirmCleanup: async () => true,
    };
    const { res, slotDir } = await runFresh(fx, port, clock, mono);
    expect(counters.waitCalls).toBe(1);
    expect(counters.kills).toEqual([]);
    expect(res.exitCode, res.message).toBe(0);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("pass");
    expect(rec["cleanup_confirmed"]).toBe(true);
  });
});
