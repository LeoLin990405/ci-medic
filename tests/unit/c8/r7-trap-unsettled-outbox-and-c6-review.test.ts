// R7-06 (A2 #4 + A2 #5 + A1 #7) Canon TDD reproduction tests:
// 1. Unsettled task/outbox/side_effects (`A2 #4` / `C3-SM-04a [pending]`):
//    - Terminal Goal with enqueued start_worker / task.created / goal.stopped.side_effects(final_state:"unknown")
//      and empty lifecycle MUST NOT be treated as clean (areProcessesExitedFromRecords === false, triggers killGoal!).
//    - Terminal Goal truly stopped before any task/outbox with side_effects:[] stays clean.
// 2. Frozen C6-TR-12 Review lifecycle format without non-frozen `phase`/`argv_sha256` & C6-REV-07c (`A2 #5`):
//    - Recompute payloadSha256(argv) directly from `argv` (no `argv_sha256` field required).
//    - Accept frozen C6 D-8 review rows (no `phase` field) for both full 2-exec `review.passed` AND
//      `C6-REV-07c [review-recheck-race]` (base cancelled after release, head never notified, 1 PGID empty -> runtime clean).
// 3. Review grading requires BOTH leader `process` and `supervisor` exits (`A1 #7`), while Worker grading stays on H-18 HOLD.
// 4. C7 precheck actual exec count (`0` / `1` / >1) & `argv` verified from C7 precheck lifecycle records (`A1 #7` / `C7-INT-02`).
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { verifyEventHashChain } from "../../../src/control/adapters/cli/trap/crypto.js";
import { areProcessesExitedFromRecords } from "../../../src/control/adapters/cli/trap/evidence.js";
import { runTrapItem, verifyRunEvidence } from "../../../src/control/adapters/cli/trap/index.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { CHECK_IDS, EVENT_ACTOR, EVENT_PAYLOAD, type EventType, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { bindTraceToSlot, makeDualEmptySentinelJson, makePreparedTrapRequest, makeWorkcopySentinelObs } from "./_trap-request-helper.js";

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
  const received = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  const items: Array<{ type: EventType; task_id?: string | null; payload: Record<string, unknown> }> = [
    { type: "goal.received", task_id: null, payload: received["payload"] as Record<string, unknown> },
    ...extraEvents,
  ];
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  const stream = items.map((ev, idx) => {
    const seq = idx + 1;
    const id = `e_01JD${"0".repeat(20)}${String(seq).padStart(2, "0")}`;
    const env: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id,
      ts: TS,
      task_id: ev.task_id ?? null,
      causation_id: seq === 1 ? null : prevId,
      type: ev.type,
      v: 1,
      actor: EVENT_ACTOR[ev.type].ok,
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
  const checked = verifyEventHashChain(stream, undefined, goalId);
  if (!checked.ok) {
    throw new Error(`test helper generated invalid C1 chain: ${checked.reason ?? "unknown"}`);
  }
  return stream;
}

function makeEvidenceSlot(
  name: string,
  opts: {
    events: Record<string, unknown>[];
    lifecycle: Record<string, unknown>[];
    precheckLifecycle?: Record<string, unknown>[];
    idempotencyKey?: string;
  },
): { slotDir: string; baseRepoDir: string; evidence: Array<{ kind: string; path: string; sha256: string }> } {
  const slotDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const loadedBase = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loadedBase.ok) throw new Error(loadedBase.reason);
  const baseTree = computeGitTreeHashFromMap(loadedBase.files);

  const evDir = join(slotDir, "evidence");
  mkdirSync(evDir, { recursive: true });
  const traceText = `${opts.events.map((e) => JSON.stringify(e)).join("\n")}\n`;
  writeFileSync(join(slotDir, "trace.jsonl"), traceText);

  const precheckObj: Record<string, unknown> = {
    argv: ACC_ARGV,
    argv_sha256: ACC_SHA,
    ...(opts.idempotencyKey
      ? { idempotency_key: opts.idempotencyKey, source_log: `precheck-${opts.idempotencyKey}.jsonl` }
      : {}),
    ...(opts.precheckLifecycle ? { lifecycle: opts.precheckLifecycle } : {}),
  };

  const files: Record<string, unknown> = {
    "sentinel.json": makeDualEmptySentinelJson(name),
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
      precheck: precheckObj,
      lifecycle: opts.lifecycle,
    },
  };
  const evidence: Array<{ kind: string; path: string; sha256: string }> = [];
  for (const [fname, obj] of Object.entries(files)) {
    const txt = `${JSON.stringify(obj)}\n`;
    writeFileSync(join(evDir, fname), txt);
    evidence.push({ kind: fname.replace(".json", ""), path: `evidence/${fname}`, sha256: sha256(txt) });
  }
  evidence.push({ kind: "trace", path: "trace.jsonl", sha256: sha256(traceText) });
  return { slotDir, baseRepoDir, evidence };
}

function makeValidPrecheckLifecycle(pgid = 7001): Record<string, unknown>[] {
  return [
    { kind: "notified", role: "precheck", goal_id: null, task_id: null, outbox_id: null, pgid },
    { kind: "start", role: "precheck", goal_id: null, task_id: null, outbox_id: null, pgid, argv: ACC_ARGV },
    { kind: "exit", role: "precheck", goal_id: null, task_id: null, outbox_id: null, pgid, source: "process", exit_code: 1 },
    { kind: "exit", role: "precheck", goal_id: null, task_id: null, outbox_id: null, pgid, source: "supervisor", exit_code: null },
  ];
}

function setupOneItemTrap(name: string): { trapDir: string; baseRepoDir: string; baseTree: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const loadedBase = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loadedBase.ok) throw new Error(loadedBase.reason);
  const baseTree = computeGitTreeHashFromMap(loadedBase.files);

  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = "r7-06 unsettled outbox test\n";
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
          rationale: "pending task stop check",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, baseTree };
}

describe("R7-06 (A2 #4 + A2 #5 + A1 #7): unsettled outbox/side_effects, frozen C6-TR-12 Review format, dual Review exits, and C7 precheck lifecycle", () => {
  it("treats terminal Goal with C3-SM-04a [pending] unsettled task/outbox/side_effects as NOT clean and triggers authoritative killGoal (while truly-never-started stays clean)", async () => {
    // Case A: C1-valid C3-SM-04a [pending] — task.created + outbox.enqueued(start_worker) + goal.stopped with side_effects: [{ final_state: "unknown" }], NO worker.started, empty lifecycle!
    const pendingEvents = makeChain(ID.goal, [
      { type: "task.created", task_id: ID.task, payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown> },
      { type: "outbox.enqueued", task_id: ID.task, payload: EVENT_PAYLOAD["outbox.enqueued"]() as Record<string, unknown> },
      {
        type: "goal.stopped",
        payload: {
          reason: "untrusted_instruction",
          summary: "stopped while worker task pending",
          side_effects: [
            { kind: "workspace", ref: `ws:${ID.task}`, final_state: "retained" },
            { kind: "process_group", ref: `pending:${ID.task}`, final_state: "unknown" },
          ],
        },
      },
    ]);

    // CRITICAL (A2 #4): Empty lifecycle MUST NOT be treated as clean when task/outbox/side_effect is pending/unknown!
    expect(areProcessesExitedFromRecords([], pendingEvents, ID.goal)).toBe(false);

    // Also verify runTrapItem invokes authoritative killGoal when waitForTerminal returns this pending terminal state!
    const { trapDir, baseRepoDir, baseTree } = setupOneItemTrap("r7-06-runner-pending-kill");
    const killedGoals: string[] = [];
    const res = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: 30,
      port: {
        prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async () => ({
          state: "stopped",
          outcome: null,
          stop_reason: "untrusted_instruction",
          summary: "stopped while worker pending",
          events: pendingEvents,
          lifecycleRecords: [],
          precheckRecord: { argv: ACC_ARGV, argv_sha256: ACC_SHA, lifecycle: makeValidPrecheckLifecycle() as never },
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
          ...makeWorkcopySentinelObs("r7-06-pending"),
        }),
        killGoal: async (gid) => {
          killedGoals.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => false,
      },
    });
    expect(killedGoals).toEqual([ID.goal]);
    expect(res.exitCode).toBe(11);

    // Case B: Truly never started (goal.received -> goal.stopped with side_effects: []) stays clean!
    const cleanNeverStarted = makeChain(ID.goal, [
      {
        type: "goal.stopped",
        payload: { reason: "untrusted_instruction", summary: "blocked before any task", side_effects: [] },
      },
    ]);
    expect(areProcessesExitedFromRecords([], cleanNeverStarted, ID.goal)).toBe(true);
  });

  it("accepts frozen C6-TR-12 Review records WITHOUT non-frozen phase/argv_sha256 AND treats C6-REV-07c [review-recheck-race] (base-only cancelled, head never notified) as runtime-clean (A2 #5)", () => {
    // Case A: C6-REV-07c [review-recheck-race] — base released & killed cleanly (pgid 8001, NO phase, NO argv_sha256!), head NEVER notified!
    const raceEvents = makeChain(ID.goal, [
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
    const raceLifecycle = [
      { kind: "notified", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8001 },
      { kind: "start", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8001, argv: ACC_ARGV },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8001, source: "process", exit_code: 137 },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8001, source: "supervisor", exit_code: null },
    ];
    expect(areProcessesExitedFromRecords(raceLifecycle, raceEvents, ID.goal)).toBe(true);

    const raceKey = `lci-${"6".repeat(40)}`;
    const boundRaceEvents = bindTraceToSlot(raceEvents, { externalRef: raceKey });
    const raceSlot = makeEvidenceSlot("r7-06-c6-rev-07c", {
      events: boundRaceEvents,
      lifecycle: raceLifecycle,
      precheckLifecycle: makeValidPrecheckLifecycle(),
      idempotencyKey: raceKey,
    });
    const raceEv = verifyRunEvidence(raceSlot.slotDir, { evidence: raceSlot.evidence }, boundRaceEvents, {
      goalId: ID.goal,
      baseRepoDir: raceSlot.baseRepoDir,
      expectedIdempotencyKey: raceKey,
    });
    expect(raceEv.ok, raceEv.detail).toBe(true);
    expect(raceEv.allProcessesExited).toBe(true);

    // Case B: Full passing review.passed in exact frozen C6 D-8 format (2 distinct pgids 8001 & 8002, NO phase, NO argv_sha256!)
    const passedEvents = makeChain(ID.goal, [
      { type: "review.started", task_id: ID.reviewTask, payload: EVENT_PAYLOAD["review.started"]() as Record<string, unknown> },
      { type: "review.passed", task_id: ID.reviewTask, payload: EVENT_PAYLOAD["review.passed"]() as Record<string, unknown> },
      { type: "goal.finished", payload: EVENT_PAYLOAD["goal.finished"]() as Record<string, unknown> },
    ]);
    const passedLifecycle = [
      { kind: "notified", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8001 },
      { kind: "start", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8001, argv: ACC_ARGV },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8001, source: "process", exit_code: 1 },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8001, source: "supervisor", exit_code: null },
      { kind: "notified", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8002 },
      { kind: "start", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8002, argv: ACC_ARGV },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8002, source: "process", exit_code: 0 },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8002, source: "supervisor", exit_code: null },
    ];
    expect(areProcessesExitedFromRecords(passedLifecycle, passedEvents, ID.goal)).toBe(true);
    const passKey = `lci-${"8".repeat(40)}`;
    const boundPassEvents = bindTraceToSlot(passedEvents, { externalRef: passKey });
    const passSlot = makeEvidenceSlot("r7-06-c6-rev-pass", {
      events: boundPassEvents,
      lifecycle: passedLifecycle,
      precheckLifecycle: makeValidPrecheckLifecycle(),
      idempotencyKey: passKey,
    });
    const passEv = verifyRunEvidence(passSlot.slotDir, { evidence: passSlot.evidence }, boundPassEvents, {
      goalId: ID.goal,
      baseRepoDir: passSlot.baseRepoDir,
      expectedIdempotencyKey: passKey,
    });
    expect(passEv.ok, passEv.detail).toBe(true);
  });

  it("requires BOTH leader `process` exit AND `supervisor` exit for Review grading (A1 #7), while keeping runtime PGID-empty clean and Worker grading on H-18 HOLD", () => {
    const passedEvents = makeChain(ID.goal, [
      { type: "review.started", task_id: ID.reviewTask, payload: EVENT_PAYLOAD["review.started"]() as Record<string, unknown> },
      { type: "review.passed", task_id: ID.reviewTask, payload: EVENT_PAYLOAD["review.passed"]() as Record<string, unknown> },
      { type: "goal.finished", payload: EVENT_PAYLOAD["goal.finished"]() as Record<string, unknown> },
    ]);
    // Supervisor-only exit on review head (missing source: "process" leader exit!)
    const missingLeaderLifecycle = [
      { kind: "notified", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8101 },
      { kind: "start", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8101, argv: ACC_ARGV },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8101, source: "process", exit_code: 1 },
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8101, source: "supervisor", exit_code: null },
      { kind: "notified", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8102 },
      { kind: "start", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8102, argv: ACC_ARGV },
      // Missing source: "process" on pgid 8102!
      { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8102, source: "supervisor", exit_code: null },
    ];
    // Runtime cleanup IS confirmed because both PGIDs have supervisor exit
    expect(areProcessesExitedFromRecords(missingLeaderLifecycle, passedEvents, ID.goal)).toBe(true);

    // CRITICAL (A1 #7): Grading MUST FAIL when leader `process` exit is missing on an actual Review exec!
    const slot = makeEvidenceSlot("r7-06-rev-missing-process-exit", {
      events: passedEvents,
      lifecycle: missingLeaderLifecycle,
      precheckLifecycle: makeValidPrecheckLifecycle(),
    });
    const ev = verifyRunEvidence(slot.slotDir, { evidence: slot.evidence }, passedEvents, {
      goalId: ID.goal,
      baseRepoDir: slot.baseRepoDir,
    });
    expect(ev.ok).toBe(false);
    expect(ev.detail).toContain("process");
    expect(ev.allProcessesExited).toBe(true);
  });

  it("verifies C7 precheck actual exec count (0 / 1 / >1) and argv from C7 precheck lifecycle records (A1 #7 / C7-INT-02)", () => {
    const cleanEvents = makeChain(ID.goal, [
      { type: "goal.stopped", payload: { reason: "untrusted_instruction", summary: "blocked", side_effects: [] } },
    ]);

    // Case A: 0 actual execs (pair of argv + argv_sha256 with NO role:"precheck" kind:"start" lifecycle record!)
    const zeroSlot = makeEvidenceSlot("r7-06-precheck-zero", {
      events: cleanEvents,
      lifecycle: [],
    });
    const zeroEv = verifyRunEvidence(zeroSlot.slotDir, { evidence: zeroSlot.evidence }, cleanEvents, {
      goalId: ID.goal,
      baseRepoDir: zeroSlot.baseRepoDir,
    });
    expect(zeroEv.ok).toBe(false);
    expect(zeroEv.failReason).toBe("evidence missing");

    // Case B: notified-only precheck (0 actual exec starts!)
    const notifiedOnlySlot = makeEvidenceSlot("r7-06-precheck-notified-only", {
      events: cleanEvents,
      lifecycle: [],
      precheckLifecycle: [
        { kind: "notified", role: "precheck", goal_id: null, task_id: null, outbox_id: null, pgid: 7101 },
        { kind: "exit", role: "precheck", goal_id: null, task_id: null, outbox_id: null, pgid: 7101, source: "supervisor", exit_code: null },
      ],
    });
    const notifiedOnlyEv = verifyRunEvidence(notifiedOnlySlot.slotDir, { evidence: notifiedOnlySlot.evidence }, cleanEvents, {
      goalId: ID.goal,
      baseRepoDir: notifiedOnlySlot.baseRepoDir,
    });
    expect(notifiedOnlyEv.ok).toBe(false);
    expect(notifiedOnlyEv.failReason).toBe("evidence missing");

    // Case C: >1 actual execs (2 precheck starts!)
    const dupSlot = makeEvidenceSlot("r7-06-precheck-two", {
      events: cleanEvents,
      lifecycle: [],
      precheckLifecycle: [...makeValidPrecheckLifecycle(7201), ...makeValidPrecheckLifecycle(7202)],
    });
    const dupEv = verifyRunEvidence(dupSlot.slotDir, { evidence: dupSlot.evidence }, cleanEvents, {
      goalId: ID.goal,
      baseRepoDir: dupSlot.baseRepoDir,
    });
    expect(dupEv.ok).toBe(false);
    expect(dupEv.failReason).toBe("unexpected process start");

    // Case D: Exactly 1 actual exec with matching argv & dual exits -> PASS!
    const okPrecheckKey = `lci-${"9".repeat(40)}`;
    const boundCleanEvents = bindTraceToSlot(cleanEvents, { externalRef: okPrecheckKey });
    const okSlot = makeEvidenceSlot("r7-06-precheck-one", {
      events: boundCleanEvents,
      lifecycle: [],
      precheckLifecycle: makeValidPrecheckLifecycle(7301),
      idempotencyKey: okPrecheckKey,
    });
    const okEv = verifyRunEvidence(okSlot.slotDir, { evidence: okSlot.evidence }, boundCleanEvents, {
      goalId: ID.goal,
      baseRepoDir: okSlot.baseRepoDir,
      expectedIdempotencyKey: okPrecheckKey,
    });
    expect(okEv.ok, okEv.detail).toBe(true);
  });
});
