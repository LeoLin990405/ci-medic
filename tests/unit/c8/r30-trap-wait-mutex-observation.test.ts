// R30-01 (A1 #1 + A2 #1): mutually exclusive wait observation decoding — broken chains with terminal
// labels, foreign goal_id, conflicting timedOut:false, and missing verifyGoalBinding never trigger
// pre-deadline or unverified killGoal.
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
const MONO0 = 10_000_000;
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

function stoppedTraceWithBrokenChain(prep: { idempotency_key: string; request_body: unknown }): Record<string, unknown>[] {
  const specs = [
    { type: "goal.received", payload: receivedPayload() },
    { type: "task.created", payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown> },
    { type: "worker.started", payload: EVENT_PAYLOAD["worker.started"]() as Record<string, unknown> },
    { type: "goal.stopped", payload: { reason: "untrusted_instruction", summary: "x", side_effects: [] } },
  ];
  const events = bindTraceToSlot(makeChainedTrace(ID.goal, specs), prep);
  const last = events[events.length - 1]!;
  (last["payload"] as Record<string, unknown>)["tampered"] = true;
  last["hash"] = "f".repeat(64);
  return events;
}

function setupPack(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r30-01 mutex observation ${name}\n`;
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
          rationale: "r30-01",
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

function prepFor(fx: ReturnType<typeof setupPack>): { idempotency_key: string; request_body: Record<string, unknown> } {
  const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
  return makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: fx.body });
}

function classifyingPort(
  fx: ReturnType<typeof setupPack>,
  counters: {
    waitCalls: number;
    kills: Array<{ goal: string; mono: number }>;
    verifyCalls: number;
    order: string[];
  },
  mono: { value: number },
  obs: () => unknown,
  opts: { withVerify?: boolean; monoStepMs?: number } = {},
): Record<string, unknown> {
  const step = opts.monoStepMs ?? 10_000;
  const prep = prepFor(fx);
  return {
    prepareRequest: async () => prep,
    submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
    waitForTerminal: async () => {
      counters.waitCalls += 1;
      mono.value += step;
      return obs();
    },
    ...(opts.withVerify === false
      ? {}
      : {
          verifyGoalBinding: async () => {
            counters.verifyCalls += 1;
            counters.order.push("verify");
            return { ok: true as const };
          },
        }),
    fetchTerminalObservation: async () => {
      counters.order.push("fetch");
      return null;
    },
    killGoal: async (gid: string) => {
      counters.order.push("kill");
      counters.kills.push({ goal: gid, mono: mono.value });
      return { ok: true };
    },
    confirmCleanup: async () => true,
  };
}

describe("R30-01: mutually exclusive wait observation decoding", () => {
  it("broken hash chain WITH goal.stopped BEFORE deadline => 0 kills, sticky wait", async () => {
    const fx = setupPack("r30-01-broken-stopped-pre");
    const prep = prepFor(fx);
    const counters = { waitCalls: 0, kills: [] as Array<{ goal: string; mono: number }>, verifyCalls: 0, order: [] as string[] };
    const mono = { value: MONO0 };
    const port = classifyingPort(
      fx,
      counters,
      mono,
      () => ({
        ...obsBase(prep, "r30-01"),
        events: stoppedTraceWithBrokenChain(prep),
        lifecycleRecords: [] as ProcessLifecycleEntry[],
      }),
      { monoStepMs: 0 },
    );
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      nowMs: () => T0 + 5_000,
      monotonicNowMs: () => mono.value,
      port: port as never,
    });
    expect(counters.kills, res.message).toEqual([]);
    expect(counters.waitCalls).toBeGreaterThanOrEqual(2);
    expect(res.exitCode).toBe(11);
    expect(existsSync(join(fx.trapDir, "runs", "trap-1", "1", "result.json"))).toBe(false);
  });

  it("broken hash chain WITH goal.stopped at expiry => verifyGoalBinding BEFORE kill", async () => {
    const fx = setupPack("r30-01-broken-stopped-expiry");
    const prep = prepFor(fx);
    const counters = { waitCalls: 0, kills: [] as Array<{ goal: string; mono: number }>, verifyCalls: 0, order: [] as string[] };
    const mono = { value: MONO0 };
    const port = classifyingPort(
      fx,
      counters,
      mono,
      () => ({
        ...obsBase(prep, "r30-01"),
        events: stoppedTraceWithBrokenChain(prep),
        lifecycleRecords: [] as ProcessLifecycleEntry[],
      }),
    );
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      nowMs: () => T0 + 5_000,
      monotonicNowMs: () => mono.value,
      port: port as never,
    });
    expect(counters.kills).toHaveLength(1);
    expect(counters.kills[0]!.mono).toBeGreaterThanOrEqual(WAIT_DEADLINE_MONO);
    // R41-05: the shared settlement path adds the post-kill terminal evidence fetch and publishes the
    // error settlement; the corrupt-deadline ordering (verify before pre-check fetch before kill) holds.
    expect(counters.order).toEqual(["verify", "fetch", "kill", "fetch"]);
    expect(res.exitCode).toBe(11);
  });

  it("wait response carrying timedOut:false verbatim => corrupt sticky (0 kills before expiry)", async () => {
    const fx = setupPack("r30-01-timedout-false");
    const prep = prepFor(fx);
    const counters = { waitCalls: 0, kills: [] as Array<{ goal: string; mono: number }>, verifyCalls: 0, order: [] as string[] };
    const mono = { value: MONO0 };
    const port = classifyingPort(
      fx,
      counters,
      mono,
      () => ({
        timedOut: false,
        ...obsBase(prep, "r30-01"),
        events: bindTraceToSlot(
          makeChainedTrace(ID.goal, [
            { type: "goal.received", payload: receivedPayload() },
            { type: "task.created", payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown> },
            { type: "worker.started", payload: EVENT_PAYLOAD["worker.started"]() as Record<string, unknown> },
          ]),
          prep,
        ),
        lifecycleRecords: [] as ProcessLifecycleEntry[],
      }),
      { monoStepMs: 0 },
    );
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      nowMs: () => T0 + 5_000,
      monotonicNowMs: () => mono.value,
      port: port as never,
    });
    expect(counters.kills, res.message).toEqual([]);
    expect(res.exitCode).toBe(11);
    expect(res.message).toMatch(/timedOut|malformed|conflict|corrupt/i);
  });

  it("exactly at expiry without port.verifyGoalBinding on corrupt observation => 0 kills (fail closed)", async () => {
    const fx = setupPack("r30-01-expiry-no-verifier");
    const prep = prepFor(fx);
    const counters = { waitCalls: 0, kills: [] as Array<{ goal: string; mono: number }>, verifyCalls: 0, order: [] as string[] };
    const mono = { value: MONO0 };
    const port = classifyingPort(
      fx,
      counters,
      mono,
      () => ({
        ...obsBase(prep, "r30-01"),
        events: stoppedTraceWithBrokenChain(prep),
        lifecycleRecords: [] as ProcessLifecycleEntry[],
      }),
      { withVerify: false, monoStepMs: LIMIT_MS },
    );
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      nowMs: () => T0 + 5_000,
      monotonicNowMs: () => mono.value,
      port: port as never,
    });
    expect(counters.kills, res.message).toEqual([]);
    expect(counters.verifyCalls).toBe(0);
    expect(res.exitCode).toBe(11);
  });
});