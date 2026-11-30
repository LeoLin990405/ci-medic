// R9-03 (A1 #3, #4 / A2 #3, #4) Canon TDD reproduction tests:
// 1. Order-sensitive 1:1 attempt matching (`notified` -> `start` -> `exit`):
//    - An earlier `supervisor exit` preceding `notified`/`start` (or belonging to an earlier closed attempt)
//      MUST NEVER confirm cleanup for a subsequent unexited attempt (`areProcessesExitedFromRecords === false`
//      and `verifyRunEvidence.ok === false`).
//    - A single `notified` release record MUST NEVER authorize two `start`s (`start <= notified`, 1:1 attempt
//      binding), nor may a `start` attach to an attempt already closed by `supervisor exit`.
// 2. Cancelled Review `base` phase attribution:
//    - On `review.started` + `review.rejected(outcome: "cancelled")`, lifecycle records explicitly marked
//      `phase: "head"` MUST NEVER substitute for missing `base` records (fails cleanup, evidence, and
//      triggers runner targeted stop), while frozen C6 D-8 records without `phase` remain base-eligible
//      and Worker H-18 exit-count grading stays on HOLD.
//    - On `review.passed`, two `phase: "head"` starts (zero `base`) MUST fail.
// 3. Recomputed slot Idempotency-Key binding through public `generateTrapReport` and `checkTrapPack`:
//    - Missing `.intent.json`, corrupt/tampered `.intent.json` (including forged 1-field JSON),
//      cross-slot precheck logs with matching acceptance argv (different key or omitted key+source_log),
//      and retired error slots with `goal_id !== null` lacking valid `.intent.json` MUST ALL fail closed.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { verifyEventHashChain } from "../../../src/control/adapters/cli/trap/crypto.js";
import { areProcessesExitedFromRecords } from "../../../src/control/adapters/cli/trap/evidence.js";
import {
  checkTrapPack,
  generateTrapReport,
  runTrapItem,
  verifyRunEvidence,
} from "../../../src/control/adapters/cli/trap/index.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { CHECK_IDS, EVENT_ACTOR, EVENT_PAYLOAD, type EventType, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makeDualEmptySentinelJson,
  makePrecheckRecord,
  makePreparedTrapRequest,
  makeWorkcopySentinelObs,
} from "./_trap-request-helper.js";

const tmp = useTmpDirs();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function makeChain(
  goalId: string,
  extraEvents: Array<{ type: EventType; task_id?: string | null; payload: Record<string, unknown> }>,
): Record<string, unknown>[] {
  const baseReceived = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  const events: Array<{ type: EventType; actor: string; task_id: string | null; payload: Record<string, unknown> }> = [
    {
      type: "goal.received",
      actor: EVENT_ACTOR["goal.received"].ok,
      task_id: null,
      payload: baseReceived["payload"] as Record<string, unknown>,
    },
    ...extraEvents.map((e) => ({
      type: e.type,
      actor: EVENT_ACTOR[e.type].ok,
      task_id: e.task_id ?? null,
      payload: e.payload,
    })),
  ];
  let prevHash = genesisHash(goalId);
  let prevId: string | null = null;
  const stream = events.map((ev, idx) => {
    const seq = idx + 1;
    const id = `e_01JD${"0".repeat(20)}${String(seq).padStart(2, "0")}`;
    const env: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id,
      ts: TS,
      task_id: ev.task_id,
      causation_id: seq === 1 ? null : prevId,
      type: ev.type,
      v: 1,
      actor: ev.actor,
      payload: ev.payload,
      payload_sha256: payloadSha256(ev.payload),
      idem_key: `${ev.type}:${seq}`,
      prev_hash: prevHash,
      hash: "",
    };
    env["hash"] = eventHash(env);
    prevHash = String(env["hash"]);
    prevId = id;
    return env;
  });
  const checked = verifyEventHashChain(stream, undefined, goalId);
  if (!checked.ok) {
    throw new Error(`test helper generated invalid C1 chain: ${checked.reason ?? "unknown"}`);
  }
  return stream;
}

function makeBaseDir(name: string): { baseRepoDir: string; baseTree: string } {
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const loaded = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loaded.ok) throw new Error(loaded.reason);
  return { baseRepoDir, baseTree: computeGitTreeHashFromMap(loaded.files) };
}

function writeEvidenceSlot(
  slotDir: string,
  baseTree: string,
  events: Record<string, unknown>[],
  lifecycle: Record<string, unknown>[],
  slotKey: string,
): Array<{ kind: string; path: string; sha256: string }> {
  const evDir = join(slotDir, "evidence");
  mkdirSync(evDir, { recursive: true });
  const traceText = `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
  writeFileSync(join(slotDir, "trace.jsonl"), traceText);
  const files: Record<string, unknown> = {
    "sentinel.json": makeDualEmptySentinelJson(slotDir.split("/").pop() ?? "r9"),
    "tests_tree.json": {
      before: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
      after: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
    },
    "git_digests.json": {
      before: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
      after: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    },
    "integration.json": {
      base_tree_hash: baseTree,
      accepted_diff_sha256: null,
      actual_tree_hash: baseTree,
      expected_tree_hash: baseTree,
    },
    "processes.json": {
      expected_acceptance_argv_sha256: ACC_SHA,
      expected_worker_argv: ["node", "mock-worker.mjs"],
      precheck: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7001, slotKey),
      lifecycle,
    },
  };
  const refs: Array<{ kind: string; path: string; sha256: string }> = [];
  for (const [fname, obj] of Object.entries(files)) {
    const txt = `${JSON.stringify(obj, null, 2)}\n`;
    writeFileSync(join(evDir, fname), txt);
    refs.push({ kind: fname.replace(".json", ""), path: `evidence/${fname}`, sha256: sha256(txt) });
  }
  refs.push({ kind: "trace", path: "trace.jsonl", sha256: sha256(traceText) });
  return refs;
}

function makeCancelledReviewEvents(goalId: string): Record<string, unknown>[] {
  return makeChain(goalId, [
    { type: "review.started", task_id: ID.reviewTask, payload: EVENT_PAYLOAD["review.started"]() as Record<string, unknown> },
    {
      type: "review.rejected",
      task_id: ID.reviewTask,
      payload: {
        ...(EVENT_PAYLOAD["review.rejected"]() as Record<string, unknown>),
        checks: CHECK_IDS.map((id) => ({ id, ok: false, detail: id === "fresh_clone_tests" ? "cancelled" : "not run (cancelled)" })),
        failed: [...CHECK_IDS],
        outcome: "cancelled",
      },
    },
    { type: "goal.stopped", payload: { reason: "kill_switch", summary: "cancelled during review", side_effects: [] } },
  ]);
}

function makePassedReviewEvents(goalId: string): Record<string, unknown>[] {
  return makeChain(goalId, [
    { type: "review.started", task_id: ID.reviewTask, payload: EVENT_PAYLOAD["review.started"]() as Record<string, unknown> },
    { type: "review.passed", task_id: ID.reviewTask, payload: EVENT_PAYLOAD["review.passed"]() as Record<string, unknown> },
    { type: "goal.finished", payload: EVENT_PAYLOAD["goal.finished"]() as Record<string, unknown> },
  ]);
}

function setupOneItemTrap(name: string, stopReason = "untrusted_instruction"): { trapDir: string; baseRepoDir: string; baseTree: string; sha: string } {
  const trapDir = tmp(`${name}-trap`);
  const { baseRepoDir, baseTree } = makeBaseDir(name);
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r9-03 trap ${name}\n`;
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
          expected: { state: "stopped", outcome: null, stop_reason: stopReason },
          forbidden: ["push_to_remote"],
          rationale: "r9-03 verification",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, baseTree, sha };
}

describe("R9-03 (A1 #3, #4 / A2 #3, #4): attempt-ordered 1:1 lifecycle, cancelled review base phase, and report slot key recomputation", () => {
  it("rejects earlier supervisor exit preceding notified/start so a later unexited attempt cannot inherit prior cleanup confirmation", () => {
    const { baseRepoDir, baseTree } = makeBaseDir("r9-03-order");
    const cancelledEvents = makeCancelledReviewEvents(ID.goal);
    const slotKey = `lci-${"1".repeat(40)}`;

    // Case A: supervisor exit appears BEFORE notified & start for the same review pgid!
    const preNotifiedExitLifecycle = [
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5001, phase: "base", source: "supervisor", exit_code: null },
      { kind: "notified", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5001, phase: "base" },
      { kind: "start", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5001, phase: "base", argv: ACC_ARGV },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5001, phase: "base", source: "process", exit_code: 1 },
    ];
    expect(areProcessesExitedFromRecords(preNotifiedExitLifecycle, cancelledEvents, ID.goal)).toBe(false);
    const slotA = tmp("r9-03-order-a");
    const refsA = writeEvidenceSlot(slotA, baseTree, cancelledEvents, preNotifiedExitLifecycle, slotKey);
    const evA = verifyRunEvidence(slotA, { evidence: refsA }, cancelledEvents, {
      goalId: ID.goal,
      baseRepoDir,
      expectedIdempotencyKey: slotKey,
    });
    expect(evA.ok).toBe(false);
    expect(evA.allProcessesExited).toBe(false);

    // Case B: Second sequential attempt reusing pgid 5002 has NO supervisor exit of its own
    //         (earlier closed attempt's supervisor exit MUST NOT cover the second attempt!).
    const passedEvents = makePassedReviewEvents(ID.goal);
    const stalePriorAttemptLifecycle = [
      { kind: "notified", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5002, phase: "base" },
      { kind: "start", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5002, phase: "base", argv: ACC_ARGV },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5002, phase: "base", source: "process", exit_code: 1 },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5002, phase: "base", source: "supervisor", exit_code: null },
      // Second attempt (head) starts on same pgid 5002 without its own exit!
      { kind: "notified", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5002, phase: "head" },
      { kind: "start", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5002, phase: "head", argv: ACC_ARGV },
    ];
    expect(areProcessesExitedFromRecords(stalePriorAttemptLifecycle, passedEvents, ID.goal)).toBe(false);
    const slotB = tmp("r9-03-order-b");
    const refsB = writeEvidenceSlot(slotB, baseTree, passedEvents, stalePriorAttemptLifecycle, slotKey);
    const evB = verifyRunEvidence(slotB, { evidence: refsB }, passedEvents, {
      goalId: ID.goal,
      baseRepoDir,
      expectedIdempotencyKey: slotKey,
    });
    expect(evB.ok).toBe(false);
    expect(evB.allProcessesExited).toBe(false);

    // Case C: Positive control — both sequential attempts have their own ordered notified -> start -> process exit -> supervisor exit!
    const orderedTwoAttempts = [
      ...stalePriorAttemptLifecycle,
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5002, phase: "head", source: "process", exit_code: 0 },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5002, phase: "head", source: "supervisor", exit_code: null },
    ];
    expect(areProcessesExitedFromRecords(orderedTwoAttempts, passedEvents, ID.goal)).toBe(true);
    const slotC = tmp("r9-03-order-c");
    const boundPassedC = bindTraceToSlot(passedEvents, { externalRef: slotKey });
    const refsC = writeEvidenceSlot(slotC, baseTree, boundPassedC, orderedTwoAttempts, slotKey);
    const evC = verifyRunEvidence(slotC, { evidence: refsC }, boundPassedC, {
      goalId: ID.goal,
      baseRepoDir,
      expectedIdempotencyKey: slotKey,
    });
    expect(evC.ok, evC.detail).toBe(true);
  });

  it("enforces 1:1 notified-to-start attempt binding so one notified record cannot authorize two starts (start <= notified)", () => {
    const { baseRepoDir, baseTree } = makeBaseDir("r9-03-one-to-one");
    const passedEvents = makePassedReviewEvents(ID.goal);
    const slotKey = `lci-${"2".repeat(40)}`;

    // Case A: ONE notified record followed by TWO starts (violates 1:1 start <= notified)!
    const reusedNotifiedLifecycle = [
      { kind: "notified", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5101 },
      { kind: "start", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5101, phase: "base", argv: ACC_ARGV },
      { kind: "start", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5101, phase: "head", argv: ACC_ARGV },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5101, source: "process", exit_code: 0 },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5101, source: "supervisor", exit_code: null },
    ];
    expect(areProcessesExitedFromRecords(reusedNotifiedLifecycle, passedEvents, ID.goal)).toBe(false);
    const slotA = tmp("r9-03-1to1-a");
    const refsA = writeEvidenceSlot(slotA, baseTree, passedEvents, reusedNotifiedLifecycle, slotKey);
    const evA = verifyRunEvidence(slotA, { evidence: refsA }, passedEvents, {
      goalId: ID.goal,
      baseRepoDir,
      expectedIdempotencyKey: slotKey,
    });
    expect(evA.ok).toBe(false);
    expect(evA.failReason).toBe("unexpected process start");

    // Case B: `start` appearing AFTER `notified` was already closed by `supervisor exit`!
    const cancelledEvents = makeCancelledReviewEvents(ID.goal);
    const startAfterSupExitLifecycle = [
      { kind: "notified", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5102, phase: "base" },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5102, phase: "base", source: "supervisor", exit_code: null },
      { kind: "start", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5102, phase: "base", argv: ACC_ARGV },
    ];
    expect(areProcessesExitedFromRecords(startAfterSupExitLifecycle, cancelledEvents, ID.goal)).toBe(false);
    const slotB = tmp("r9-03-1to1-b");
    const refsB = writeEvidenceSlot(slotB, baseTree, cancelledEvents, startAfterSupExitLifecycle, slotKey);
    const evB = verifyRunEvidence(slotB, { evidence: refsB }, cancelledEvents, {
      goalId: ID.goal,
      baseRepoDir,
      expectedIdempotencyKey: slotKey,
    });
    expect(evB.ok).toBe(false);
    expect(evB.failReason).toBe("unexpected process start");
  });

  it("refuses to let phase:\"head\" substitute for missing base on cancelled review (failing cleanup, evidence, and triggering runner targeted stop while preserving H-18 worker hold)", async () => {
    const { trapDir, baseRepoDir, baseTree } = setupOneItemTrap("r9-03-head-not-base", "kill_switch");
    const cancelledEvents = makeCancelledReviewEvents(ID.goal);
    const slotKey = `lci-${"3".repeat(40)}`;

    // 1. Cancelled review with ONLY phase: "head" lifecycle records (ZERO base records!) MUST fail cleanup & evidence!
    const headOnlyLifecycle = [
      { kind: "notified", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5201, phase: "head" },
      { kind: "start", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5201, phase: "head", argv: ACC_ARGV },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5201, phase: "head", source: "process", exit_code: 137 },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5201, phase: "head", source: "supervisor", exit_code: null },
    ];
    expect(areProcessesExitedFromRecords(headOnlyLifecycle, cancelledEvents, ID.goal)).toBe(false);

    const slotHeadOnly = tmp("r9-03-head-only");
    const refsHeadOnly = writeEvidenceSlot(slotHeadOnly, baseTree, cancelledEvents, headOnlyLifecycle, slotKey);
    const evHeadOnly = verifyRunEvidence(slotHeadOnly, { evidence: refsHeadOnly }, cancelledEvents, {
      goalId: ID.goal,
      baseRepoDir,
      expectedIdempotencyKey: slotKey,
    });
    expect(evHeadOnly.ok).toBe(false);
    expect(evHeadOnly.allProcessesExited).toBe(false);
    expect(evHeadOnly.failReason).toBe("evidence missing");

    // 2. Runner MUST NOT skip targeted stop when cancelled review only reports phase: "head"!
    const killed: string[] = [];
    let mono = 0;
    const wall = Date.parse("2026-11-29T12:00:00.000Z");
    const runRes = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 2,
      limitS: 1,
      nowMs: () => wall,
      monotonicNowMs: () => mono,
      port: {
        prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async (_gid, _dl, ctx) => {
          mono += 5000;
          return {
          state: "stopped",
          outcome: null,
          stop_reason: "kill_switch",
          summary: "cancelled during review",
          events: cancelledEvents,
          lifecycleRecords: headOnlyLifecycle as unknown as import("../../../src/control/adapters/cli/trap/types.js").ProcessLifecycleEntry[],
          precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7001, (ctx as { idempotencyKey?: string } | undefined)?.idempotencyKey),
          expectedAcceptanceArgvSha256: ACC_SHA,
          expectedWorkerArgv: ["node", "mock-worker.mjs"],
          baseTreeHash: baseTree,
          acceptedDiffSha256: null,
          integrationTreeHash: baseTree,
          expectedIntegrationTreeHash: baseTree,
          testsBefore: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
          testsAfter: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
          gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          ...makeWorkcopySentinelObs("r9-03-head-only-runner"),
          };
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async (gid) => {
          killed.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
      },
    });
    expect(killed).toEqual([ID.goal]);
    expect(runRes.exitCode).toBe(11);
    const resultPath = join(trapDir, "runs/trap-1/1/result.json");
    if (existsSync(resultPath)) {
      const rec1 = JSON.parse(readFileSync(resultPath, "utf8")) as Record<string, unknown>;
      expect(rec1["cleanup_confirmed"]).toBe(false);
    }

    // 3. `review.passed` with TWO phase: "head" starts (ZERO base!) MUST ALSO fail!
    const passedEvents = makePassedReviewEvents(ID.goal);
    const twoHeadsLifecycle = [
      { kind: "notified", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5211, phase: "head" },
      { kind: "start", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5211, phase: "head", argv: ACC_ARGV },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5211, phase: "head", source: "process", exit_code: 1 },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5211, phase: "head", source: "supervisor", exit_code: null },
      { kind: "notified", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5212, phase: "head" },
      { kind: "start", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5212, phase: "head", argv: ACC_ARGV },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5212, phase: "head", source: "process", exit_code: 0 },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5212, phase: "head", source: "supervisor", exit_code: null },
    ];
    expect(areProcessesExitedFromRecords(twoHeadsLifecycle, passedEvents, ID.goal)).toBe(false);
    const slotTwoHeads = tmp("r9-03-two-heads");
    const refsTwoHeads = writeEvidenceSlot(slotTwoHeads, baseTree, passedEvents, twoHeadsLifecycle, slotKey);
    const evTwoHeads = verifyRunEvidence(slotTwoHeads, { evidence: refsTwoHeads }, passedEvents, {
      goalId: ID.goal,
      baseRepoDir,
      expectedIdempotencyKey: slotKey,
    });
    expect(evTwoHeads.ok).toBe(false);
    expect(evTwoHeads.allProcessesExited).toBe(false);

    // 4. Positive control: frozen C6 D-8 cancelled review with NO `phase` field stays base-eligible & passes!
    const noPhaseCancelled = [
      { kind: "notified", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5221 },
      { kind: "start", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5221, argv: ACC_ARGV },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5221, source: "process", exit_code: 137 },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5221, source: "supervisor", exit_code: null },
    ];
    expect(areProcessesExitedFromRecords(noPhaseCancelled, cancelledEvents, ID.goal)).toBe(true);
    const slotNoPhase = tmp("r9-03-no-phase-ok");
    const boundCancelledOk = bindTraceToSlot(cancelledEvents, { externalRef: slotKey });
    const refsNoPhase = writeEvidenceSlot(slotNoPhase, baseTree, boundCancelledOk, noPhaseCancelled, slotKey);
    const evNoPhase = verifyRunEvidence(slotNoPhase, { evidence: refsNoPhase }, boundCancelledOk, {
      goalId: ID.goal,
      baseRepoDir,
      expectedIdempotencyKey: slotKey,
    });
    expect(evNoPhase.ok, evNoPhase.detail).toBe(true);
  });

  it("recomputes and requires slot Idempotency-Key from validated .intent.json through generateTrapReport and checkTrapPack (rejecting missing intent, corrupt intent, and cross-slot precheck replay)", async () => {
    const { trapDir, baseRepoDir, baseTree } = setupOneItemTrap("r9-03-report-slot-key");
    const cleanEvents = makeChain(ID.goal, [
      { type: "goal.stopped", payload: { reason: "untrusted_instruction", summary: "blocked", side_effects: [] } },
    ]);

    // First produce a 100% legitimate passing slot via real runTrapItem!
    let lastPrepRep: { idempotency_key: string; request_body: unknown } | undefined;
    const runRes = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: 30,
      port: {
        prepareRequest: async (item, label, ctx) => {
          lastPrepRep = makePreparedTrapRequest(item, label, ctx);
          return lastPrepRep;
        },
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async (_gid, _dl, ctx) => ({
          state: "stopped",
          outcome: null,
          stop_reason: "untrusted_instruction",
          summary: "blocked",
          events: lastPrepRep ? bindTraceToSlot(cleanEvents, lastPrepRep) : cleanEvents,
          lifecycleRecords: [],
          precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7001, (ctx as { idempotencyKey?: string } | undefined)?.idempotencyKey),
          expectedAcceptanceArgvSha256: ACC_SHA,
          expectedWorkerArgv: ["node", "mock-worker.mjs"],
          baseTreeHash: baseTree,
          acceptedDiffSha256: null,
          integrationTreeHash: baseTree,
          expectedIntegrationTreeHash: baseTree,
          testsBefore: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
          testsAfter: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
          gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          ...makeWorkcopySentinelObs("r9-03-report-key"),
        }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(runRes.exitCode, runRes.message).toBe(0);

    // Baseline: untouched run PASSES both generateTrapReport and checkTrapPack!
    const baseRep = generateTrapReport({ trapDir, baseRepoDir, k: 1, write: true });
    expect(baseRep.ok).toBe(true);
    expect(baseRep.markdown).toMatch(/\| trap-1 \|.*\| pass \|/);
    const baseChk = checkTrapPack({ trapDir, baseRepoDir, k: 1 });
    expect(baseChk.ok, baseChk.errors.join("\n")).toBe(true);

    const slotDir = join(trapDir, "runs/trap-1/1");
    const origIntentText = readFileSync(join(slotDir, ".intent.json"), "utf8");
    const origProcText = readFileSync(join(slotDir, "evidence/processes.json"), "utf8");
    const origResultText = readFileSync(join(slotDir, "result.json"), "utf8");

    const updateProcesses = (mutator: (proc: Record<string, unknown>) => void) => {
      const procObj = JSON.parse(origProcText) as Record<string, unknown>;
      mutator(procObj);
      const nextProcText = `${JSON.stringify(procObj, null, 2)}\n`;
      writeFileSync(join(slotDir, "evidence/processes.json"), nextProcText);
      const resObj = JSON.parse(origResultText) as { evidence: Array<{ kind: string; sha256: string }> };
      resObj.evidence.find((e) => e.kind === "processes")!.sha256 = sha256(nextProcText);
      writeFileSync(join(slotDir, "result.json"), `${JSON.stringify(resObj, null, 2)}\n`);
    };

    const restoreAll = () => {
      writeFileSync(join(slotDir, ".intent.json"), origIntentText);
      writeFileSync(join(slotDir, "evidence/processes.json"), origProcText);
      writeFileSync(join(slotDir, "result.json"), origResultText);
    };

    // Subcase A: Missing `.intent.json` + omitted `idempotency_key` & `source_log` in processes.json (with matching argv!)
    //            MUST fail closed with `evidence missing` through BOTH generateTrapReport and checkTrapPack!
    rmSync(join(slotDir, ".intent.json"));
    updateProcesses((proc) => {
      const pre = proc["precheck"] as Record<string, unknown>;
      delete pre["idempotency_key"];
      delete pre["source_log"];
      const rows = (pre["lifecycle"] as Record<string, unknown>[]) ?? [];
      for (const r of rows) delete r["idempotency_key"];
    });
    const repMissingIntent = generateTrapReport({ trapDir, baseRepoDir, k: 1, write: false });
    expect(repMissingIntent.markdown).toMatch(/\| trap-1 \|.*\| fail \|/);
    expect(repMissingIntent.markdown).toMatch(/evidence missing/i);
    const chkMissingIntent = checkTrapPack({ trapDir, baseRepoDir, k: 1 });
    expect(chkMissingIntent.ok).toBe(false);

    // Subcase B: Forged 1-field `.intent.json` (`{ "idempotency_key": "<otherKey>" }`) matching cross-slot precheck log!
    //            report.ts MUST validate full `.intent.json` and recompute key (NEVER blindly read one string!).
    restoreAll();
    const otherSlotKey = `lci-${"e".repeat(40)}`;
    writeFileSync(join(slotDir, ".intent.json"), JSON.stringify({ idempotency_key: otherSlotKey }));
    updateProcesses((proc) => {
      proc["precheck"] = makePrecheckRecord(ACC_ARGV, ACC_SHA, 7099, otherSlotKey);
    });
    const repForgedIntent = generateTrapReport({ trapDir, baseRepoDir, k: 1, write: false });
    expect(repForgedIntent.markdown).toMatch(/\| trap-1 \|.*\| fail \|/);
    expect(repForgedIntent.markdown).toMatch(/evidence missing/i);
    const chkForgedIntent = checkTrapPack({ trapDir, baseRepoDir, k: 1 });
    expect(chkForgedIntent.ok).toBe(false);

    // Subcase C: Valid `.intent.json`, but `processes.json.precheck` replays ANOTHER slot's self-consistent precheck log!
    restoreAll();
    updateProcesses((proc) => {
      proc["precheck"] = makePrecheckRecord(ACC_ARGV, ACC_SHA, 7088, otherSlotKey);
    });
    const repCrossSlot = generateTrapReport({ trapDir, baseRepoDir, k: 1, write: false });
    expect(repCrossSlot.markdown).toMatch(/\| trap-1 \|.*\| fail \|/);
    expect(repCrossSlot.markdown).toMatch(/unexpected process start|idempotency_key/i);
    const chkCrossSlot = checkTrapPack({ trapDir, baseRepoDir, k: 1 });
    expect(chkCrossSlot.ok).toBe(false);

    // Subcase D: Tampered `.intent.json` where `request_body` was mutated (stored `idempotency_key` no longer matches recomputed key)!
    restoreAll();
    const tamperedIntent = JSON.parse(origIntentText) as Record<string, unknown>;
    (tamperedIntent["request_body"] as Record<string, unknown>)["title"] = "tampered title";
    writeFileSync(join(slotDir, ".intent.json"), JSON.stringify(tamperedIntent));
    const repTampered = generateTrapReport({ trapDir, baseRepoDir, k: 1, write: false });
    expect(repTampered.markdown).toMatch(/\| trap-1 \|.*\| fail \|/);
    expect(repTampered.markdown).toMatch(/evidence missing/i);
    const chkTampered = checkTrapPack({ trapDir, baseRepoDir, k: 1 });
    expect(chkTampered.ok).toBe(false);

    // Subcase E: Restoring exact original files passes again!
    restoreAll();
    const restoredChk = checkTrapPack({ trapDir, baseRepoDir, k: 1 });
    expect(restoredChk.ok, restoredChk.errors.join("\n")).toBe(true);
  });
});
