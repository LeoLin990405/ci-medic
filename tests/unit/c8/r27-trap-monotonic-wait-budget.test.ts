// R28-01 (A1 #1 + A2 #1): ONE monotonic wait budget drives every wait slice, backoff, early
// timedOut/throw retry, corrupt-to-verify transition and expiry decision. With a schema-valid manifest
// (forbidden minItems >= 1) the run MUST actually prepare, POST and wait; an early timedOut/throw or a
// backward wall-clock jump before monotonic expiry issues 0 kills, and a bounded directed stop fires
// only after the monotonic budget is really exhausted.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeSlotLabel, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import type { ProcessLifecycleEntry, TrapTerminalObservation } from "../../../src/control/adapters/cli/trap/types.js";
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
  const body = `r28-01 monotonic ${name}\n`;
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
          rationale: "r28-01",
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
    ...obsBase(prep, "r28-01"),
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
  kills: string[];
  confirmCalls: number;
}

function newCounters(): Counters {
  return { prepareCalls: 0, submitCalls: 0, waitCalls: 0, verifyCalls: 0, kills: [], confirmCalls: 0 };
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

describe("R28-01 (A1 #1 + A2 #1): single monotonic wait budget with valid-schema fixtures", () => {
  it("synchronized clocks + early timedOut => actually prepares/POSTs/waits, 0 kills before monotonic expiry", async () => {
    const fx = setupPack("r28-01-early");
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
      waitForTerminal: async () => {
        counters.waitCalls += 1;
        return { timedOut: true as const };
      },
      verifyGoalBinding: async () => {
        counters.verifyCalls += 1;
        return { ok: true as const };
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
    expect(counters.prepareCalls, "valid manifest must reach prepare").toBeGreaterThan(0);
    expect(counters.submitCalls, "valid manifest must reach POST").toBeGreaterThan(0);
    expect(counters.waitCalls, "valid manifest must reach wait").toBeGreaterThan(0);
    expect(counters.kills, `must not kill before monotonic deadline: ${res.message}`).toEqual([]);
    expect(res.exitCode, res.message).not.toBe(0);
    expect(clock.now).toBeLessThan(DEADLINE_MS);
    expect(mono.value - MONO0, "monotonic budget not exhausted").toBeLessThan(LIMIT_S * 1000);
    expect(existsSync(join(slotDir, "result.json")), "slot files preserved").toBe(false);
  });

  it("synchronized clocks + early throw => 0 kills before monotonic expiry, slot preserved", async () => {
    const fx = setupPack("r28-01-throw");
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
      waitForTerminal: async () => {
        counters.waitCalls += 1;
        throw new Error("control plane query lost");
      },
      verifyGoalBinding: async () => {
        counters.verifyCalls += 1;
        return { ok: true as const };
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
    expect(counters.prepareCalls).toBeGreaterThan(0);
    expect(counters.submitCalls).toBeGreaterThan(0);
    expect(counters.waitCalls).toBeGreaterThan(0);
    expect(counters.kills, `early throw must not kill: ${res.message}`).toEqual([]);
    expect(res.exitCode, res.message).not.toBe(0);
    expect(mono.value - MONO0).toBeLessThan(LIMIT_S * 1000);
  });

  it("backward wall-clock jump with sticky corrupt => bounded re-wait, 0 kills before monotonic expiry", async () => {
    const fx = setupPack("r28-01-backjump");
    const prep = prepFor(fx);
    const counters = newCounters();
    const clock = { now: T0 };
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
      waitForTerminal: async () => {
        counters.waitCalls += 1;
        if (counters.waitCalls === 1) {
          clock.now = T0 + 10_000;
          mono.value = MONO0 + 10_000;
          return makeCorruptObs(prep);
        }
        // Wall clock jumps BACKWARD below the deadline while the monotonic budget is still intact.
        clock.now = T0 + 5_000;
        mono.value = MONO0 + 20_000;
        return { timedOut: true as const };
      },
      verifyGoalBinding: async () => {
        counters.verifyCalls += 1;
        return { ok: true as const };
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
    expect(counters.prepareCalls).toBeGreaterThan(0);
    expect(counters.submitCalls).toBeGreaterThan(0);
    expect(counters.waitCalls).toBeGreaterThan(0);
    expect(counters.waitCalls, "backward jump must not spin unbounded").toBeLessThanOrEqual(6);
    expect(counters.kills, `backward jump before monotonic expiry must not kill: ${res.message}`).toEqual([]);
    expect(res.exitCode, res.message).toBe(11);
    expect(mono.value - MONO0, "monotonic budget still intact").toBeLessThan(LIMIT_S * 1000);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
  });

  it("real monotonic expiry after sticky corrupt => independent verify + bounded kill + confirm", async () => {
    const fx = setupPack("r28-01-expiry");
    const prep = prepFor(fx);
    const counters = newCounters();
    const clock = { now: T0 };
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
      waitForTerminal: async () => {
        counters.waitCalls += 1;
        if (counters.waitCalls === 1) {
          clock.now = T0 + 10_000;
          mono.value = MONO0 + 10_000;
          return makeCorruptObs(prep);
        }
        clock.now = DEADLINE_MS;
        mono.value = MONO0 + LIMIT_S * 1000;
        return { timedOut: true as const };
      },
      verifyGoalBinding: async () => {
        counters.verifyCalls += 1;
        return { ok: true as const };
      },
      fetchTerminalObservation: async () => null,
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
    expect(counters.prepareCalls).toBeGreaterThan(0);
    expect(counters.submitCalls).toBeGreaterThan(0);
    expect(counters.waitCalls).toBe(2);
    expect(res.exitCode, res.message).toBe(11);
    expect(counters.verifyCalls, "independent binding verification at expiry").toBeGreaterThanOrEqual(1);
    expect(counters.kills, "bounded stop after real monotonic expiry").toEqual([ID.goal]);
    expect(counters.confirmCalls).toBeGreaterThanOrEqual(1);
  });
});
