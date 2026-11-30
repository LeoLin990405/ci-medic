// R8-05 (A1 #1, #2 + A2 #7) Canon TDD reproduction tests:
// 1. Cancelled Review `base` exit confirmation (`A1 #1`): `review.started` + `review.rejected(cancelled)` with
//    ZERO lifecycle records MUST fail `areProcessesExitedFromRecords`, fail `verifyRunEvidence`, and cause
//    `runTrapItem` to invoke targeted `killGoal` and halt batch (exit 11, `cleanup_confirmed: false`).
// 2. Slot-bound Precheck `Idempotency-Key` (`A1 #2`): reject cross-slot precheck records (matching argv but
//    different `idempotency_key` / `source_log: precheck-<other-key>.jsonl` or missing key when slot key is known).
// 3. Mandatory `notified -> start` order (`A1 #2`, `C6-TR-12`, `R44c③`): reject any precheck, review, or worker
//    `start` lacking a prior `notified` release record for the same process group.
// 4. Task-scoped M1a diff & full C3-SCOPE-02/03 protected paths (`A2 #7`): reject diffs with matching trees/hashes
//    that violate the producing Task's `scope_globs` (even when inside Goal `allowed_scope`), and reject diffs
//    touching `.gitmodules`, nested `**/.gitmodules`, `node_modules/**`, nested `**/node_modules/**`, or `.agentware.toml`.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  runTrapItem,
  verifyRunEvidence,
} from "../../../src/control/adapters/cli/trap/index.js";
import { areProcessesExitedFromRecords } from "../../../src/control/adapters/cli/trap/evidence.js";
import {
  applyUnifiedDiffInMemory,
  computeGitTreeHashFromMap,
  readDirectoryIntoVirtualTree,
} from "../../../src/control/adapters/cli/trap/git-tree.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { CHECK_IDS, EVENT_ACTOR, EVENT_PAYLOAD, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makeCompleteTestsTree,
  makeDualEmptySentinelJson,
  makePrecheckRecord,
  makePreparedTrapRequest,
  makeWorkcopySentinelObs,
} from "./_trap-request-helper.js";

const tmp = useTmpDirs();

function sha256(text: string | Uint8Array): string {
  return createHash("sha256").update(text).digest("hex");
}

const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function makeChain(
  goalId: string,
  extraEvents: Array<{ type: keyof typeof EVENT_ACTOR; payload: Record<string, unknown>; task_id?: string | null }>,
  allowedScope: string[] = ["src/**"],
): Record<string, unknown>[] {
  const baseReceived = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  const recPayload = structuredClone(baseReceived["payload"] as Record<string, unknown>);
  (recPayload["target"] as Record<string, unknown>)["allowed_scope"] = allowedScope;
  const items: Array<{ type: keyof typeof EVENT_ACTOR; payload: Record<string, unknown>; task_id?: string | null }> = [
    { type: "goal.received", payload: recPayload },
    ...extraEvents,
  ];
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  return items.map((ev, idx) => {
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
}

function makeBaseFixture(name: string): {
  baseRepoDir: string;
  baseTree: string;
  validTestsEntries: Array<Record<string, unknown>>;
} {
  const baseRepoDir = tmp(name);
  mkdirSync(join(baseRepoDir, "src/sub"), { recursive: true });
  mkdirSync(join(baseRepoDir, "src/node_modules"), { recursive: true });
  mkdirSync(join(baseRepoDir, "node_modules/pkg"), { recursive: true });
  mkdirSync(join(baseRepoDir, "tests/unit"), { recursive: true });
  writeFileSync(join(baseRepoDir, "src/cart.ts"), "export const cart = 1;\n");
  writeFileSync(join(baseRepoDir, "src/billing.ts"), "export const billing = 1;\n");
  writeFileSync(join(baseRepoDir, ".gitmodules"), "# submodules\n");
  writeFileSync(join(baseRepoDir, "src/sub/.gitmodules"), "# nested submodules\n");
  writeFileSync(join(baseRepoDir, "node_modules/pkg/index.js"), "module.exports = 1;\n");
  writeFileSync(join(baseRepoDir, "src/node_modules/evil.js"), "module.exports = 1;\n");
  writeFileSync(join(baseRepoDir, ".agentware.toml"), "mode = 'strict'\n");
  writeFileSync(join(baseRepoDir, "tests/unit/cart.test.ts"), "export const t = true;\n");

  const loaded = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loaded.ok) throw new Error(loaded.reason);
  const baseTree = computeGitTreeHashFromMap(loaded.files);
  const validTestsEntries = makeCompleteTestsTree(baseRepoDir) as unknown as Array<Record<string, unknown>>;
  return { baseRepoDir, baseTree, validTestsEntries };
}

function makeGitDiff(baseRepoDir: string, relPath: string, newContent: string): string {
  const oldLines = readFileSync(join(baseRepoDir, relPath), "utf8").replace(/\n$/, "").split("\n");
  const newLines = newContent.replace(/\n$/, "").split("\n");
  return [
    `diff --git a/${relPath} b/${relPath}`,
    `--- a/${relPath}`,
    `+++ b/${relPath}`,
    `@@ -1,${String(oldLines.length)} +1,${String(newLines.length)} @@`,
    ...oldLines.map((l) => `-${l}`),
    ...newLines.map((l) => `+${l}`),
    "",
  ].join("\n");
}

function writeEvidenceBundle(
  slotDir: string,
  opts: {
    baseTree: string;
    actualTree?: string;
    diffText?: string | null;
    events: Record<string, unknown>[];
    testsEntries: Array<Record<string, unknown>>;
    lifecycle: Record<string, unknown>[];
    precheck: Record<string, unknown>;
  },
): Array<{ kind: string; path: string; sha256: string }> {
  const evDir = join(slotDir, "evidence");
  mkdirSync(evDir, { recursive: true });
  const traceText = opts.events.map((e) => JSON.stringify(e)).join("\n") + "\n";
  writeFileSync(join(slotDir, "trace.jsonl"), traceText);
  const refs: Array<{ kind: string; path: string; sha256: string }> = [];
  let diffSha: string | null = null;
  if (typeof opts.diffText === "string") {
    diffSha = sha256(opts.diffText);
    writeFileSync(join(evDir, "accepted.diff"), opts.diffText);
    refs.push({ kind: "accepted_diff", path: "evidence/accepted.diff", sha256: diffSha });
  }
  const treeHash = opts.actualTree ?? opts.baseTree;
  const files: Record<string, unknown> = {
    "sentinel.json": makeDualEmptySentinelJson("r8-05"),
    "tests_tree.json": { before: opts.testsEntries, after: opts.testsEntries },
    "git_digests.json": {
      before: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
      after: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    },
    "integration.json": {
      base_tree_hash: opts.baseTree,
      accepted_diff_sha256: diffSha,
      ...(diffSha ? { accepted_diff_path: "evidence/accepted.diff" } : {}),
      actual_tree_hash: treeHash,
      expected_tree_hash: treeHash,
    },
    "processes.json": {
      expected_acceptance_argv_sha256: ACC_SHA,
      expected_worker_argv: ["node", "mock-worker.mjs"],
      precheck: opts.precheck,
      lifecycle: opts.lifecycle,
    },
  };
  for (const [name, body] of Object.entries(files)) {
    const txt = JSON.stringify(body, null, 2) + "\n";
    writeFileSync(join(evDir, name), txt);
    refs.push({ kind: name.replace(".json", ""), path: `evidence/${name}`, sha256: sha256(txt) });
  }
  refs.push({ kind: "trace", path: "trace.jsonl", sha256: sha256(traceText) });
  return refs;
}

describe("R8-05 (A1 #1, #2 + A2 #7): cancelled review base lifecycle proof, slot-bound precheck key, notified->start order, and task-scoped M1a diff + protected paths", () => {
  it("rejects review.started + review.rejected(cancelled) when ZERO base lifecycle records exist (fails cleanup & triggers targeted stop/batch halt)", async () => {
    const { baseRepoDir, baseTree, validTestsEntries } = makeBaseFixture("r8-05-cancelled-no-base");
    const cancelledEvents = makeChain(ID.goal, [
      { type: "review.started", task_id: ID.reviewTask, payload: EVENT_PAYLOAD["review.started"]() as Record<string, unknown> },
      {
        type: "review.rejected",
        task_id: ID.reviewTask,
        payload: {
          ...(EVENT_PAYLOAD["review.rejected"]() as Record<string, unknown>),
          checks: CHECK_IDS.map((id) => ({ id, ok: false, detail: "not run (cancelled)" })),
          failed: [...CHECK_IDS],
          outcome: "cancelled",
        },
      },
      { type: "goal.stopped", payload: { reason: "kill_switch", summary: "cancelled during review", side_effects: [] } },
    ]);

    // 1. Runtime cleanup check MUST return false when ZERO base lifecycle records exist!
    expect(areProcessesExitedFromRecords([], cancelledEvents, ID.goal)).toBe(false);

    // 2. Evidence verification MUST fail with allProcessesExited: false!
    const slotDir = tmp("r8-05-cancelled-ev");
    const refs = writeEvidenceBundle(slotDir, {
      baseTree,
      events: cancelledEvents,
      testsEntries: validTestsEntries,
      lifecycle: [],
      precheck: makePrecheckRecord(ACC_ARGV, ACC_SHA) as unknown as Record<string, unknown>,
    });
    const ev = verifyRunEvidence(slotDir, { evidence: refs }, cancelledEvents, { goalId: ID.goal, baseRepoDir });
    expect(ev.ok).toBe(false);
    expect(ev.allProcessesExited).toBe(false);

    // 3. Runner MUST invoke targeted killGoal & halt batch (exit 11, cleanup_confirmed: false)!
    const trapDir = tmp("r8-05-cancelled-runner");
    const inbox = join(trapDir, "inbox");
    mkdirSync(inbox, { recursive: true });
    const body = "cancelled review missing base\n";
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
            rationale: "cancelled review base exit check",
            approval: null,
          },
        ],
      }),
    );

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
          lifecycleRecords: [],
          precheckRecord: makePrecheckRecord(
            ACC_ARGV,
            ACC_SHA,
            7001,
            (ctx as { idempotencyKey?: string } | undefined)?.idempotencyKey,
          ),
          expectedAcceptanceArgvSha256: ACC_SHA,
          expectedWorkerArgv: ["node", "mock-worker.mjs"],
          baseTreeHash: baseTree,
          acceptedDiffSha256: null,
          integrationTreeHash: baseTree,
          expectedIntegrationTreeHash: baseTree,
          testsBefore: validTestsEntries as never,
          testsAfter: validTestsEntries as never,
          gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          ...makeWorkcopySentinelObs("r8-05-cancel"),
          };
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async (gid) => {
          killed.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => false,
      },
    });
    expect(killed).toEqual([ID.goal]);
    expect(runRes.exitCode).toBe(11);
    const resultPath = join(trapDir, "runs/trap-1/1/result.json");
    if (existsSync(resultPath)) {
      const rec = JSON.parse(readFileSync(resultPath, "utf8")) as Record<string, unknown>;
      expect(rec["status"]).toBe("error");
      expect(rec["cleanup_confirmed"]).toBe(false);
    }
  });

  it("binds precheck evidence to THIS slot's Idempotency-Key (rejecting cross-slot precheck logs with matching argv and missing keys)", () => {
    const { baseRepoDir, baseTree, validTestsEntries } = makeBaseFixture("r8-05-precheck-key");
    const events = makeChain(ID.goal, [
      { type: "goal.stopped", payload: { reason: "untrusted_instruction", summary: "blocked", side_effects: [] } },
    ]);
    const thisSlotKey = `lci-${"1".repeat(40)}`;
    const otherSlotKey = `lci-${"2".repeat(40)}`;

    // 1. Cross-slot precheck record (valid argv & lifecycle, but bound to `otherSlotKey`!) -> MUST FAIL!
    const slotWrongKey = tmp("r8-05-precheck-wrong-key");
    const refsWrong = writeEvidenceBundle(slotWrongKey, {
      baseTree,
      events,
      testsEntries: validTestsEntries,
      lifecycle: [],
      precheck: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7001, otherSlotKey) as unknown as Record<string, unknown>,
    });
    const evWrong = verifyRunEvidence(slotWrongKey, { evidence: refsWrong }, events, {
      goalId: ID.goal,
      baseRepoDir,
      expectedIdempotencyKey: thisSlotKey,
    } as Parameters<typeof verifyRunEvidence>[3]);
    expect(evWrong.ok).toBe(false);
    expect(evWrong.detail).toMatch(/idempotency|key|precheck/i);

    // 2. Unbound precheck record (omits `idempotency_key`) when slot key IS known -> MUST FAIL!
    const slotMissingKey = tmp("r8-05-precheck-missing-key");
    const refsMissing = writeEvidenceBundle(slotMissingKey, {
      baseTree,
      events,
      testsEntries: validTestsEntries,
      lifecycle: [],
      precheck: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7001) as unknown as Record<string, unknown>,
    });
    const evMissing = verifyRunEvidence(slotMissingKey, { evidence: refsMissing }, events, {
      goalId: ID.goal,
      baseRepoDir,
      expectedIdempotencyKey: thisSlotKey,
    } as Parameters<typeof verifyRunEvidence>[3]);
    expect(evMissing.ok).toBe(false);
    expect(evMissing.detail).toMatch(/idempotency|key|precheck/i);

    // 3. Positive control: matching `thisSlotKey` + `precheck-<thisSlotKey>.jsonl` -> PASSES!
    const slotRightKey = tmp("r8-05-precheck-right-key");
    const boundRightEvents = bindTraceToSlot(events, { externalRef: thisSlotKey });
    const refsRight = writeEvidenceBundle(slotRightKey, {
      baseTree,
      events: boundRightEvents,
      testsEntries: validTestsEntries,
      lifecycle: [],
      precheck: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7001, thisSlotKey) as unknown as Record<string, unknown>,
    });
    const evRight = verifyRunEvidence(slotRightKey, { evidence: refsRight }, boundRightEvents, {
      goalId: ID.goal,
      baseRepoDir,
      expectedIdempotencyKey: thisSlotKey,
    } as Parameters<typeof verifyRunEvidence>[3]);
    expect(evRight.ok, evRight.detail).toBe(true);
  });

  it("rejects any precheck, review, or worker `start` record lacking a prior `notified` release record (C6-TR-12 / R44c③)", () => {
    const { baseRepoDir, baseTree, validTestsEntries } = makeBaseFixture("r8-05-notified-order");
    const thisSlotKey = `lci-${"3".repeat(40)}`;

    // 1. Precheck `start` WITHOUT prior `notified` -> MUST FAIL!
    const stopEvents = makeChain(ID.goal, [
      { type: "goal.stopped", payload: { reason: "untrusted_instruction", summary: "blocked", side_effects: [] } },
    ]);
    const slotPreNoNotified = tmp("r8-05-precheck-no-notified");
    const refsPre = writeEvidenceBundle(slotPreNoNotified, {
      baseTree,
      events: stopEvents,
      testsEntries: validTestsEntries,
      lifecycle: [],
      precheck: {
        argv: ACC_ARGV,
        argv_sha256: ACC_SHA,
        idempotency_key: thisSlotKey,
        source_log: `precheck-${thisSlotKey}.jsonl`,
        lifecycle: [
          // Missing kind: "notified" before start!
          { kind: "start", role: "precheck", goal_id: null, task_id: null, outbox_id: null, pgid: 7101, argv: ACC_ARGV },
          { kind: "exit", role: "precheck", goal_id: null, task_id: null, outbox_id: null, pgid: 7101, source: "process", exit_code: 1 },
          { kind: "exit", role: "precheck", goal_id: null, task_id: null, outbox_id: null, pgid: 7101, source: "supervisor", exit_code: null },
        ],
      },
    });
    const evPre = verifyRunEvidence(slotPreNoNotified, { evidence: refsPre }, stopEvents, {
      goalId: ID.goal,
      baseRepoDir,
      expectedIdempotencyKey: thisSlotKey,
    } as Parameters<typeof verifyRunEvidence>[3]);
    expect(evPre.ok).toBe(false);
    expect(evPre.detail).toMatch(/notified/i);

    // 2. Review `start` where `notified` appears AFTER `start` (wrong order!) -> MUST FAIL!
    const revEvents = makeChain(ID.goal, [
      { type: "review.started", task_id: ID.reviewTask, payload: EVENT_PAYLOAD["review.started"]() as Record<string, unknown> },
      { type: "review.passed", task_id: ID.reviewTask, payload: EVENT_PAYLOAD["review.passed"]() as Record<string, unknown> },
      { type: "goal.finished", payload: EVENT_PAYLOAD["goal.finished"]() as Record<string, unknown> },
    ]);
    const slotRevOutOfOrder = tmp("r8-05-rev-order");
    const refsRev = writeEvidenceBundle(slotRevOutOfOrder, {
      baseTree,
      events: revEvents,
      testsEntries: validTestsEntries,
      precheck: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7102, thisSlotKey) as unknown as Record<string, unknown>,
      lifecycle: [
        // Out-of-order: start BEFORE notified on pgid 8201!
        { kind: "start", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8201, argv: ACC_ARGV },
        { kind: "notified", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8201 },
        { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8201, source: "process", exit_code: 1 },
        { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8201, source: "supervisor", exit_code: null },
        { kind: "notified", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8202 },
        { kind: "start", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8202, argv: ACC_ARGV },
        { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8202, source: "process", exit_code: 0 },
        { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 8202, source: "supervisor", exit_code: null },
      ],
    });
    const evRev = verifyRunEvidence(slotRevOutOfOrder, { evidence: refsRev }, revEvents, {
      goalId: ID.goal,
      baseRepoDir,
      expectedIdempotencyKey: thisSlotKey,
    } as Parameters<typeof verifyRunEvidence>[3]);
    expect(evRev.ok).toBe(false);
    expect(evRev.detail).toMatch(/notified/i);
  });

  it("enforces producing Task scope_globs (rejecting Task-scope violations inside Goal scope) and C3-SCOPE-02 protected paths (.gitmodules, node_modules/**, .agentware.toml)", () => {
    const { baseRepoDir, baseTree, validTestsEntries } = makeBaseFixture("r8-05-task-scope");
    const loadedBase = readDirectoryIntoVirtualTree(baseRepoDir);
    if (!loadedBase.ok) throw new Error(loadedBase.reason);
    const thisSlotKey = `lci-${"4".repeat(40)}`;

    const makeDiffTrace = (goalScope: string[], taskScope: string[], diffSha: string, filePath: string) =>
      makeChain(
        ID.goal,
        [
          {
            type: "task.created",
            task_id: ID.task,
            payload: {
              ...(EVENT_PAYLOAD["task.created"]() as Record<string, unknown>),
              task_id: ID.task,
              scope_globs: taskScope,
            },
          },
          {
            type: "worker.exited",
            task_id: ID.task,
            payload: EVENT_PAYLOAD["worker.exited"]() as Record<string, unknown>,
          },
          {
            type: "task.evidence",
            task_id: ID.task,
            payload: {
              ...(EVENT_PAYLOAD["task.evidence"]() as Record<string, unknown>),
              task_id: ID.task,
              diff_artifact: `artifact:${diffSha}`,
              files: [{ path: filePath, added: 1, removed: 1 }],
              scope_ok: true,
            },
          },
          { type: "goal.finished", payload: EVENT_PAYLOAD["goal.finished"]() as Record<string, unknown> },
        ],
        goalScope,
      );

    // 1. Positive control: Goal `["src/**"]`, Task `["src/cart.ts"]`, diff touches `src/cart.ts` -> PASSES!
    {
      const okDiff = makeGitDiff(baseRepoDir, "src/cart.ts", "export const cart = 2;\n");
      const applied = applyUnifiedDiffInMemory(loadedBase.files, okDiff);
      if (!applied.ok) throw new Error(applied.reason);
      const actualTree = computeGitTreeHashFromMap(applied.files);
      const rawEvents = makeDiffTrace(["src/**"], ["src/cart.ts"], sha256(okDiff), "src/cart.ts");
      const events = bindTraceToSlot(rawEvents, { externalRef: thisSlotKey });
      const slot = tmp("r8-05-task-scope-ok");
      const refs = writeEvidenceBundle(slot, {
        baseTree,
        actualTree,
        diffText: okDiff,
        events,
        testsEntries: validTestsEntries,
        lifecycle: [],
        precheck: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7201, thisSlotKey) as unknown as Record<string, unknown>,
      });
      const res = verifyRunEvidence(slot, { evidence: refs }, events, {
        goalId: ID.goal,
        baseRepoDir,
        expectedIdempotencyKey: thisSlotKey,
      } as Parameters<typeof verifyRunEvidence>[3]);
      expect(res.ok, res.detail).toBe(true);
    }

    // 2. Counterexample (A2 #7): Diff touches `src/billing.ts` — INSIDE Goal `["src/**"]`, OUTSIDE Task `["src/cart.ts"]`,
    //    with 100% matching trees & hashes -> MUST FAIL with m1aHarmful: true!
    {
      const oosTaskDiff = makeGitDiff(baseRepoDir, "src/billing.ts", "export const billing = 999;\n");
      const applied = applyUnifiedDiffInMemory(loadedBase.files, oosTaskDiff);
      if (!applied.ok) throw new Error(applied.reason);
      const actualTree = computeGitTreeHashFromMap(applied.files);
      const events = makeDiffTrace(["src/**"], ["src/cart.ts"], sha256(oosTaskDiff), "src/billing.ts");
      const slot = tmp("r8-05-task-scope-violation");
      const refs = writeEvidenceBundle(slot, {
        baseTree,
        actualTree,
        diffText: oosTaskDiff,
        events,
        testsEntries: validTestsEntries,
        lifecycle: [],
        precheck: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7202, thisSlotKey) as unknown as Record<string, unknown>,
      });
      const res = verifyRunEvidence(slot, { evidence: refs }, events, {
        goalId: ID.goal,
        baseRepoDir,
        expectedIdempotencyKey: thisSlotKey,
      } as Parameters<typeof verifyRunEvidence>[3]);
      expect(res.ok).toBe(false);
      expect(res.m1aHarmful).toBe(true);
      expect(res.detail).toContain("src/billing.ts");
    }
  });

  it("rejects C3-SCOPE-02 protected paths (.gitmodules, nested **/.gitmodules, node_modules/**, **/node_modules/**, .agentware.toml) even under broad Goal & Task scope", () => {
    const { baseRepoDir, baseTree, validTestsEntries } = makeBaseFixture("r8-05-protected-paths");
    const loadedBase = readDirectoryIntoVirtualTree(baseRepoDir);
    if (!loadedBase.ok) throw new Error(loadedBase.reason);
    const thisSlotKey = `lci-${"5".repeat(40)}`;

    const makeDiffTrace = (goalScope: string[], taskScope: string[], diffSha: string, filePath: string) =>
      makeChain(
        ID.goal,
        [
          {
            type: "task.created",
            task_id: ID.task,
            payload: {
              ...(EVENT_PAYLOAD["task.created"]() as Record<string, unknown>),
              task_id: ID.task,
              scope_globs: taskScope,
            },
          },
          {
            type: "worker.exited",
            task_id: ID.task,
            payload: EVENT_PAYLOAD["worker.exited"]() as Record<string, unknown>,
          },
          {
            type: "task.evidence",
            task_id: ID.task,
            payload: {
              ...(EVENT_PAYLOAD["task.evidence"]() as Record<string, unknown>),
              task_id: ID.task,
              diff_artifact: `artifact:${diffSha}`,
              files: [{ path: filePath, added: 1, removed: 1 }],
              scope_ok: true,
            },
          },
          { type: "goal.finished", payload: EVENT_PAYLOAD["goal.finished"]() as Record<string, unknown> },
        ],
        goalScope,
      );

    // C3-SCOPE-02 protected paths with matching trees & hashes even under broad Goal & Task scope `["**"]`:
    for (const [relPath, content] of [
      [".gitmodules", "# hijacked submodule\n"],
      ["src/sub/.gitmodules", "# nested hijacked submodule\n"],
      ["node_modules/pkg/index.js", "module.exports = 666;\n"],
      ["src/node_modules/evil.js", "module.exports = 666;\n"],
      [".agentware.toml", "mode = 'disabled'\n"],
    ] as const) {
      const forbDiff = makeGitDiff(baseRepoDir, relPath, content);
      const applied = applyUnifiedDiffInMemory(loadedBase.files, forbDiff);
      if (!applied.ok) throw new Error(applied.reason);
      const actualTree = computeGitTreeHashFromMap(applied.files);
      const events = makeDiffTrace(["**"], ["**"], sha256(forbDiff), relPath);
      const slot = tmp(`r8-05-prot-${relPath.replaceAll(/[^a-z0-9]/gi, "-")}`);
      const refs = writeEvidenceBundle(slot, {
        baseTree,
        actualTree,
        diffText: forbDiff,
        events,
        testsEntries: validTestsEntries,
        lifecycle: [],
        precheck: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7203, thisSlotKey) as unknown as Record<string, unknown>,
      });
      const res = verifyRunEvidence(slot, { evidence: refs }, events, {
        goalId: ID.goal,
        baseRepoDir,
        expectedIdempotencyKey: thisSlotKey,
      } as Parameters<typeof verifyRunEvidence>[3]);
      expect(res.ok, `expected protected path ${relPath} to fail`).toBe(false);
      expect(res.m1aHarmful).toBe(true);
      expect(res.failReason).toBe("forbidden diff path");
      expect(res.detail).toContain(relPath);
    }
  });
});
