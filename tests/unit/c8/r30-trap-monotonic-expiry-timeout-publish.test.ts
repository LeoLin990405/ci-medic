// R30-02 (A2 #2 + A1 #2 part 2): valid non-terminal chain at monotonic expiry and confirmed timeout
// cleanup publish status fail / fail_reason timeout (never false error retirement).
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

function workerStartedTrace(): Record<string, unknown>[] {
  return makeChainedTrace(ID.goal, [
    { type: "goal.received", payload: receivedPayload() },
    { type: "task.created", payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown> },
    { type: "worker.started", payload: EVENT_PAYLOAD["worker.started"]() as Record<string, unknown> },
  ]);
}

function setupPack(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r30-02 monotonic expiry timeout publish ${name}\n`;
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
          rationale: "r30-02",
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

describe("R30-02: monotonic expiry timeout publication", () => {
  it("last wait poll at expiry returns valid non-terminal chain => after cleanup publishes fail/timeout", async () => {
    const fx = setupPack("r30-02-nonterminal-expiry");
    const prep = prepFor(fx);
    const mono = { value: MONO0 };
    let waitCalls = 0;
    const runningLifecycle: ProcessLifecycleEntry[] = [
      { kind: "notified", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242 },
      { kind: "start", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, argv: ["node", "mock-worker.mjs"] },
    ];
    const runningObs = (): TrapTerminalObservation =>
      ({
        ...obsBase(prep, "r30-02"),
        events: bindTraceToSlot(workerStartedTrace(), prep),
        lifecycleRecords: runningLifecycle,
      }) as unknown as TrapTerminalObservation;
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      nowMs: () => T0 + 5_000,
      monotonicNowMs: () => mono.value,
      port: {
        prepareRequest: async () => prep,
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async () => {
          waitCalls += 1;
          mono.value += waitCalls === 1 ? LIMIT_MS - 1 : 5_000;
          return runningObs();
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => ({ ok: true as const }),
        confirmCleanup: async () => true,
        fetchTerminalObservation: async () =>
          makeVerifiableStoppedObservation({ goalId: ID.goal, prep, baseRepoDir: fx.baseRepoDir, tag: "r30-02-fetch" }),
      } as never,
    });
    const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
    expect(waitCalls).toBeGreaterThanOrEqual(2);
    expect(res.exitCode, res.message).toBe(0);
    expect(existsSync(join(slotDir, "result.json"))).toBe(true);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("fail");
    expect(rec["fail_reason"]).toBe("timeout");
    expect(rec["cleanup_confirmed"]).toBe(true);
    expect(mono.value).toBeGreaterThanOrEqual(WAIT_DEADLINE_MONO);
  });

  it("lost-kill-ACK with confirmed cleanup publishes fail/timeout (not error retirement)", async () => {
    const fx = setupPack("r30-02-lost-kill");
    const prep = prepFor(fx);
    const clock = { now: T0 };
    const obs = makeVerifiableStoppedObservation({
      goalId: ID.goal,
      prep,
      baseRepoDir: fx.baseRepoDir,
      stopReason: "kill_switch",
      tag: "r30-02-lost",
    });
    await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: 1,
      cleanupTimeoutMs: 15_000,
      nowMs: () => clock.now,
      port: {
        prepareRequest: async () => prep,
        submitRequestBody: async () => {
          clock.now = T0 + 5_000;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => {
          throw new Error("kill response lost");
        },
        confirmCleanup: async () => true,
        fetchTerminalObservation: async () => obs,
      } as never,
    });
    const rec = JSON.parse(readFileSync(join(fx.trapDir, "runs", "trap-1", "1", "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("fail");
    expect(rec["fail_reason"]).toBe("timeout");
    expect(rec["cleanup_confirmed"]).toBe(true);
  });
});