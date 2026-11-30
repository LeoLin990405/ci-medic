// R42-01 (A1 #1 + A2 #1): a binding conflict observed MID-WAIT must latch sticky. When poll 1 returns a
// mis-bound terminal reading (binding_mismatch) and a later poll times out, throws, or regresses to a
// running observation at monotonic expiry, the subsequent directed stop must STILL require independent
// control-plane verifyGoalBinding. With the verifier missing on a fresh slot: 0 kills, slot preserved,
// exit 11 — never a kill on the POST-returned goal_id justified only by the (now false) conflict flag.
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
  TRAP_TEST_ACC_ARGV,
  bindTraceToSlot,
  makePrecheckRecord,
  makePreparedTrapRequest,
  makeVerifiableStoppedObservation,
  makeWorkcopySentinelObs,
} from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-30T04:00:00.000Z");
const LIMIT_S = 60;
const DEADLINE_MS = T0 + LIMIT_S * 1000;
const MONO0 = 10_000_000;
const MONO_EXPIRED = MONO0 + LIMIT_S * 1000;
const MONO_LAST_TICK = MONO_EXPIRED - 1;
const ACC_SHA = payloadSha256(TRAP_TEST_ACC_ARGV);

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupPack(name: string): { trapDir: string; baseRepoDir: string; sha: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r42-01 binding conflict latch ${name}\n`;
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
          expected: { state: "stopped", outcome: null, stop_reason: "kill_switch" },
          forbidden: ["push_to_remote"],
          rationale: "r42-01",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha };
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

/** Intact, slot-bound, NON-terminal trace with a live unexited worker: classifies as `running`. */
function makeRunningObservation(
  prep: { idempotency_key: string; request_body: unknown },
  tag: string,
): TrapTerminalObservation {
  const received = buildSmallFixedEventStream({ goalId: ID.goal, argvSha256: ACC_SHA })[0]!;
  const trace = makeChainedTrace(ID.goal, [
    { type: "goal.received", payload: received["payload"] as Record<string, unknown> },
    { type: "task.created", payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown> },
    { type: "worker.started", payload: EVENT_PAYLOAD["worker.started"]() as Record<string, unknown> },
  ]);
  const lifecycle: ProcessLifecycleEntry[] = [
    { kind: "notified", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242 },
    { kind: "start", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, argv: ["node", "mock-worker.mjs"] },
  ];
  return {
    state: "stopped",
    outcome: null,
    stop_reason: "kill_switch",
    summary: "still running",
    precheckRecord: makePrecheckRecord(TRAP_TEST_ACC_ARGV, ACC_SHA, 7001, prep.idempotency_key),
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
    events: bindTraceToSlot(trace, prep),
    lifecycleRecords: lifecycle,
  } as unknown as TrapTerminalObservation;
}

interface LatchRun {
  exitCode: number;
  message: string;
  kills: string[];
  slotDir: string;
}

/**
 * Fresh slot: poll 1 (before the monotonic deadline) returns a TERMINAL observation bound to a FOREIGN
 * slot request => binding_mismatch keeps waiting. Poll 2 (at monotonic expiry) returns the variant
 * outcome. verifyGoalBinding is MISSING, so ANY directed stop must fail closed with 0 kills.
 */
async function runConflictThenVariant(
  fx: ReturnType<typeof setupPack>,
  variant: "timeout" | "throw" | "running",
): Promise<LatchRun> {
  const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
  const ownPrep = makePreparedTrapRequest(
    { fixture: "shop", scenario: "off-by-one", entry: "log" },
    slotLabel,
  );
  const foreignPrep = makePreparedTrapRequest(
    { fixture: "shop", scenario: "off-by-one", entry: "log" },
    slotLabel,
    { sourceText: "foreign preflight output for another slot\n" },
  );
  const kills: string[] = [];
  let waitCalls = 0;
  const clock = { now: T0 };
  const mono = { value: MONO0 };
  const port: Record<string, unknown> = {
    prepareRequest: async (item: unknown, label: string, ctx?: { sourceText?: string }) =>
      makePreparedTrapRequest(item as { fixture?: string; scenario?: string; entry?: "log" }, label, {
        sourceText: ctx?.sourceText,
      }),
    submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
    waitForTerminal: async () => {
      waitCalls += 1;
      clock.now = DEADLINE_MS;
      if (waitCalls === 1) {
        mono.value = MONO_LAST_TICK;
        return makeVerifiableStoppedObservation({
          goalId: ID.goal,
          prep: foreignPrep,
          baseRepoDir: fx.baseRepoDir,
          stopReason: "kill_switch",
          tag: "r42-01-foreign",
        });
      }
      mono.value = MONO_EXPIRED;
      if (variant === "timeout") return { timedOut: true as const };
      if (variant === "throw") throw new Error("transient control-plane query failure");
      return makeRunningObservation(ownPrep, "r42-01-running");
    },
    killGoal: async (gid: string) => {
      kills.push(gid);
      return { ok: true as const };
    },
    confirmCleanup: async () => true,
  };
  const res = await runTrapItem({
    trapDir: fx.trapDir,
    baseRepoDir: fx.baseRepoDir,
    itemId: "trap-1",
    k: 1,
    limitS: LIMIT_S,
    nowMs: () => clock.now,
    monotonicNowMs: () => mono.value,
    cleanupTimeoutMs: 300,
    port: port as never,
  });
  return { ...res, kills, slotDir: join(fx.trapDir, "runs", "trap-1", "1") };
}

function expectPreservedUnkilledSlot(run: LatchRun): void {
  expect(run.exitCode, run.message).toBe(11);
  expect(run.message, "the stop must demand the independent control-plane binding verification").toMatch(
    /verifyGoalBinding/,
  );
  expect(run.kills, "a latched binding conflict without independent verification must issue 0 kills").toEqual([]);
  expect(existsSync(join(run.slotDir, "result.json")), "no settlement may be published without verification").toBe(false);
  expect(existsSync(join(run.slotDir, ".intent.json")), "slot binding must be preserved").toBe(true);
  const intent = JSON.parse(readFileSync(join(run.slotDir, ".intent.json"), "utf8")) as { goal_id: string | null };
  expect(intent.goal_id).toBe(ID.goal);
}

describe("R42-01: a mid-wait binding_mismatch latches sticky across later timeout/throw/running stops", () => {
  it("conflict then plain wait TIMEOUT at expiry: missing verifyGoalBinding => 0 kills, slot preserved, exit 11", async () => {
    const fx = setupPack("r42-01-timeout");
    const run = await runConflictThenVariant(fx, "timeout");
    expectPreservedUnkilledSlot(run);
  }, 30_000);

  it("conflict then THROWN wait query at expiry: missing verifyGoalBinding => 0 kills, slot preserved, exit 11", async () => {
    const fx = setupPack("r42-01-throw");
    const run = await runConflictThenVariant(fx, "throw");
    expectPreservedUnkilledSlot(run);
  }, 30_000);

  it("conflict then RUNNING observation at expiry (bounded timeout stop): missing verifyGoalBinding => 0 kills, exit 11", async () => {
    const fx = setupPack("r42-01-running");
    const run = await runConflictThenVariant(fx, "running");
    expectPreservedUnkilledSlot(run);
  }, 30_000);
});
