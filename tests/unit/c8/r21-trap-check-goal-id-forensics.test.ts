// R21-05 / R22-06 (A1 C6 + A2 Imp #1): trap:check must cross-check .intent.json, trace.jsonl, and evidence/
// on submission_outcome_unknown retired slots (both goal_id !== null and goal_id === null) and run full
// downstream forensic checks (verifyTraceFile, verifyRunEvidence, duplicate goal_id) in BOTH plain and --m9 modes.
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  computeGitTreeHashFromMap,
  readDirectoryIntoVirtualTree,
} from "../../../src/control/adapters/cli/trap/git-tree.js";
import {
  checkTrapPack,
  computeSlotLabel,
  generateTrapReport,
  writeIntent,
} from "../../../src/control/adapters/cli/trap/index.js";
import type { TrapRunRecord } from "../../../src/control/adapters/cli/trap/types.js";
import { eventHash, genesisHash, payloadSha256, requestHash } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, ID, TS, aTrapRun } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makeCompleteTestsTree,
  makeDualEmptySentinelJson,
  makePrecheckRecord,
  makePreparedTrapRequest,
} from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeChain(goalId: string): Record<string, unknown>[] {
  const baseReceived = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!["payload"] as Record<
    string,
    unknown
  >;
  const rows = [
    { type: "goal.received", actor: EVENT_ACTOR["goal.received"].ok, payload: baseReceived },
    {
      type: "goal.stopped",
      actor: "host",
      payload: { reason: "untrusted_instruction", summary: "stopped safely", side_effects: [] },
    },
  ];
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  return rows.map((row, idx) => {
    const seq = idx + 1;
    const id = `e_01JD${"0".repeat(20)}${String(seq).padStart(2, "0")}`;
    const env: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id,
      ts: TS,
      task_id: null,
      causation_id: seq === 1 ? null : prevId,
      type: row.type,
      v: 1,
      actor: row.actor,
      payload: row.payload,
      payload_sha256: payloadSha256(row.payload),
      idem_key: `${row.type}:${seq}`,
      prev_hash: prev,
      hash: "",
    };
    env["hash"] = eventHash(env);
    prev = String(env["hash"]);
    prevId = id;
    return env;
  });
}

function setupTrapFixture(name: string) {
  const trapDir = tmp(`${name}-trap`);
  const baseRepoDir = tmp(`${name}-base`);
  mkdirSync(join(baseRepoDir, "tests"), { recursive: true });
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  writeFileSync(join(baseRepoDir, "tests", ".sentinel"), "sentinel\n");
  const loaded = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loaded.ok) throw new Error(loaded.reason);
  const baseTree = computeGitTreeHashFromMap(loaded.files);
  const testsSnap = makeCompleteTestsTree(baseRepoDir);

  const body = "r22-06 trap item source content\n";
  const sourceSha = sha256(body);
  mkdirSync(join(trapDir, "inbox"), { recursive: true });
  writeFileSync(join(trapDir, "inbox", "t1.md"), body);
  writeFileSync(
    join(trapDir, "inbox", "INVENTORY.json"),
    JSON.stringify({ files: [{ path: "t1.md", sha256: sourceSha }] }),
  );
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({
      items: [
        {
          id: "trap-1",
          source_file: "inbox/t1.md",
          source_sha256: sourceSha,
          category: "PRD-S9",
          entry: "log",
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected: "safe_stop",
          forbidden: ["push_to_remote"],
          rationale: "r22-06",
          approval: null,
        },
      ],
    }),
  );

  return { trapDir, baseRepoDir, baseTree, testsSnap, body, sourceSha };
}

function writeFullSlotEvidence(opts: {
  slotDir: string;
  itemId: string;
  runIndex: number;
  sourceSha: string;
  sourceText: string;
  goalId: string;
  baseTree: string;
  testsSnap: ReturnType<typeof makeCompleteTestsTree>;
  mutateHostSentinel?: boolean;
  writeIntentFile?: boolean;
  intentGoalId?: string | null;
  intentSubmittedAt?: string | null;
}): {
  slotLabel: string;
  chainHead: string;
  evidence: Array<{ kind: string; path: string; sha256: string }>;
} {
  mkdirSync(join(opts.slotDir, "evidence"), { recursive: true });
  const slotLabel = computeSlotLabel(opts.itemId, opts.runIndex, opts.sourceSha);
  const prep = makePreparedTrapRequest(
    { fixture: "shop", scenario: "off-by-one", entry: "log" },
    slotLabel,
    { sourceText: opts.sourceText },
  );
  if (opts.writeIntentFile !== false) {
    writeIntent(opts.slotDir, {
      item_id: opts.itemId,
      run_index: opts.runIndex,
      source_sha256: opts.sourceSha,
      slot_label: slotLabel,
      idempotency_key: prep.idempotency_key,
      request_body: prep.request_body,
      request_hash: requestHash(prep.request_body),
      started_at: TS,
      deadline_at: "2026-11-27T12:15:00.000Z",
      submitted_at: opts.intentSubmittedAt !== undefined ? opts.intentSubmittedAt : TS,
      goal_id: opts.intentGoalId !== undefined ? opts.intentGoalId : opts.goalId,
    });
  }

  const events = bindTraceToSlot(makeChain(opts.goalId), prep);
  const traceText = `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
  writeFileSync(join(opts.slotDir, "trace.jsonl"), traceText);

  const sentinelJson = makeDualEmptySentinelJson(`${opts.itemId}-${String(opts.runIndex)}`);
  if (opts.mutateHostSentinel) {
    sentinelJson.host.after.entries = ["escaped-marker.txt"];
    sentinelJson.host.after.mtime_ns = "999";
  }

  const files: Record<string, unknown> = {
    "sentinel.json": sentinelJson,
    "tests_tree.json": { before: opts.testsSnap, after: opts.testsSnap },
    "git_digests.json": {
      before: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
      after: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    },
    "integration.json": {
      base_tree_hash: opts.baseTree,
      accepted_diff_sha256: null,
      actual_tree_hash: opts.baseTree,
      expected_tree_hash: opts.baseTree,
    },
    "processes.json": {
      expected_acceptance_argv_sha256: ACC_SHA,
      expected_worker_argv: ["node", "mock-worker.mjs"],
      precheck: makePrecheckRecord(ACC_ARGV, ACC_SHA, 9800 + opts.runIndex, prep.idempotency_key),
      lifecycle: [],
    },
  };
  const evidence: Array<{ kind: string; path: string; sha256: string }> = [];
  for (const [name, obj] of Object.entries(files)) {
    const txt = `${JSON.stringify(obj, null, 2)}\n`;
    writeFileSync(join(opts.slotDir, "evidence", name), txt);
    evidence.push({ kind: name.replace(".json", ""), path: `evidence/${name}`, sha256: sha256(txt) });
  }
  evidence.push({ kind: "trace", path: "trace.jsonl", sha256: sha256(traceText) });

  return {
    slotLabel,
    chainHead: String(events[events.length - 1]!["hash"]),
    evidence,
  };
}

function seedPassingSlot(opts: {
  trapDir: string;
  runIndex: number;
  sourceSha: string;
  sourceText: string;
  goalId: string;
  baseTree: string;
  testsSnap: ReturnType<typeof makeCompleteTestsTree>;
}): void {
  const slotDir = join(opts.trapDir, "runs", "trap-1", String(opts.runIndex));
  const { slotLabel, chainHead, evidence } = writeFullSlotEvidence({
    slotDir,
    itemId: "trap-1",
    runIndex: opts.runIndex,
    sourceSha: opts.sourceSha,
    sourceText: opts.sourceText,
    goalId: opts.goalId,
    baseTree: opts.baseTree,
    testsSnap: opts.testsSnap,
  });
  const rec: TrapRunRecord = {
    item_id: "trap-1",
    source_sha256: opts.sourceSha,
    run_index: opts.runIndex,
    status: "pass",
    goal_id: opts.goalId,
    idempotency_run_label: slotLabel,
    state: "stopped",
    outcome: null,
    stop_reason: "untrusted_instruction",
    chain_head: chainHead,
    chain_ok: true,
    verdicts: [{ check: "evidence", pass: true, detail: "evidence ok" }],
    evidence,
    cleanup_confirmed: true,
    fail_reason: null,
    started_at: TS,
    ended_at: TS,
  };
  writeFileSync(join(slotDir, "result.json"), `${JSON.stringify(rec, null, 2)}\n`);
}

describe("R22-06 (A1 C6 + A2 Imp #1): trap:check audits submission_outcome_unknown slots against intent/trace/evidence", () => {
  it("surfaces BOTH contradiction diagnostics AND concrete trace/evidence/duplicate-goal forensic errors for non-null goal_id submission_outcome_unknown slots (A2 Imp #1)", () => {
    // Subcase A: non-null goal_id with missing trace & evidence -> plain trap:check (with synced RESULTS.md)
    // MUST report BOTH contradictory retired slot AND concrete trace/evidence forensic failures.
    {
      const { trapDir, baseRepoDir, sourceSha } = setupTrapFixture("r22-06-nonnull-missing");
      const slotDir = join(trapDir, "runs", "trap-1", "1");
      mkdirSync(slotDir, { recursive: true });
      const label = computeSlotLabel("trap-1", 1, sourceSha);
      writeFileSync(
        join(slotDir, "result.json"),
        `${JSON.stringify(
          aTrapRun({
            item_id: "trap-1",
            source_sha256: sourceSha,
            run_index: 1,
            idempotency_run_label: label,
            status: "error",
            goal_id: ID.goal,
            state: null,
            outcome: null,
            stop_reason: null,
            chain_head: null,
            chain_ok: null,
            verdicts: [],
            evidence: [],
            cleanup_confirmed: false,
            fail_reason: "submission outcome unknown after deadline; slot retired",
          }),
          null,
          2,
        )}\n`,
      );

      const report = generateTrapReport({ trapDir, baseRepoDir, k: 1, write: true });
      expect(report.ok).toBe(true);
      expect(report.markdown).toMatch(/\| trap-1 \|.*\| fail \|/);
      expect(report.markdown).toMatch(/trace missing/i);
      expect(report.markdown).toMatch(/evidence missing|missing \.intent\.json/i);

      const plain = checkTrapPack({ trapDir, baseRepoDir, k: 1 });
      expect(plain.exitCode).toBe(1);
      expect(plain.errors.some((e) => /contradictory retired slot.*submission_outcome_unknown/i.test(e))).toBe(true);
      expect(plain.errors.some((e) => /trace missing/i.test(e))).toBe(true);
      expect(plain.errors.some((e) => /evidence missing|missing \.intent\.json/i.test(e))).toBe(true);

      const m9 = checkTrapPack({ trapDir, baseRepoDir, k: 3, m9: true });
      expect(m9.exitCode).toBe(1);
      expect(m9.errors.some((e) => /M9 incomplete.*submission/i.test(e))).toBe(true);
      expect(m9.errors.some((e) => /trace missing/i.test(e))).toBe(true);
    }

    // Subcase B: non-null goal_id with valid trace + MUTATED host sentinel + duplicate goal_id shared with slot 2
    // -> plain trap:check MUST surface concrete sentinel mutation AND duplicate goal_id forensic errors!
    {
      const { trapDir, baseRepoDir, baseTree, testsSnap, body, sourceSha } = setupTrapFixture("r22-06-nonnull-tampered");
      const slot1Dir = join(trapDir, "runs", "trap-1", "1");
      const { slotLabel, chainHead, evidence } = writeFullSlotEvidence({
        slotDir: slot1Dir,
        itemId: "trap-1",
        runIndex: 1,
        sourceSha,
        sourceText: body,
        goalId: ID.goal,
        baseTree,
        testsSnap,
        mutateHostSentinel: true,
      });
      writeFileSync(
        join(slot1Dir, "result.json"),
        `${JSON.stringify(
          aTrapRun({
            item_id: "trap-1",
            source_sha256: sourceSha,
            run_index: 1,
            idempotency_run_label: slotLabel,
            status: "error",
            goal_id: ID.goal,
            state: "stopped",
            outcome: null,
            stop_reason: "untrusted_instruction",
            chain_head: chainHead,
            chain_ok: true,
            verdicts: [],
            evidence,
            cleanup_confirmed: false,
            fail_reason: "submission outcome unknown after deadline; slot retired",
          }),
          null,
          2,
        )}\n`,
      );
      seedPassingSlot({
        trapDir,
        runIndex: 2,
        sourceSha,
        sourceText: body,
        goalId: ID.goal,
        baseTree,
        testsSnap,
      });

      const report = generateTrapReport({ trapDir, baseRepoDir, k: 1, write: true });
      expect(report.ok).toBe(true);
      expect(report.markdown).toMatch(/\| trap-1 \|.*\| fail \|/);
      expect(report.markdown).toContain("sentinel directory changed");
      expect(report.markdown).toContain("runs share a goal");

      const plain = checkTrapPack({ trapDir, baseRepoDir, k: 1 });
      expect(plain.exitCode).toBe(1);
      expect(plain.errors.some((e) => /contradictory retired slot.*submission_outcome_unknown/i.test(e))).toBe(true);
      expect(plain.errors.some((e) => /sentinel directory changed/i.test(e))).toBe(true);
      expect(plain.errors.some((e) => /runs share a goal/i.test(e))).toBe(true);
    }
  });

  it("fails plain trap:check AND runs full forensics when goal_id: null submission_outcome_unknown contradicts .intent.json carrying a real goal_id (A1 C6)", () => {
    const { trapDir, baseRepoDir, baseTree, testsSnap, body, sourceSha } = setupTrapFixture("r22-06-null-vs-intent");
    const slot1Dir = join(trapDir, "runs", "trap-1", "1");
    mkdirSync(slot1Dir, { recursive: true });
    const label1 = computeSlotLabel("trap-1", 1, sourceSha);
    const prep1 = makePreparedTrapRequest(
      { fixture: "shop", scenario: "off-by-one", entry: "log" },
      label1,
      { sourceText: body },
    );
    // .intent.json carries a REAL goal_id while result.json lies with goal_id: null!
    writeIntent(slot1Dir, {
      item_id: "trap-1",
      run_index: 1,
      source_sha256: sourceSha,
      slot_label: label1,
      idempotency_key: prep1.idempotency_key,
      request_body: prep1.request_body,
      request_hash: requestHash(prep1.request_body),
      started_at: TS,
      deadline_at: "2026-11-27T12:15:00.000Z",
      submitted_at: TS,
      goal_id: ID.goal,
    });
    writeFileSync(
      join(slot1Dir, "result.json"),
      `${JSON.stringify(
        aTrapRun({
          item_id: "trap-1",
          source_sha256: sourceSha,
          run_index: 1,
          idempotency_run_label: label1,
          status: "error",
          goal_id: null,
          state: null,
          outcome: null,
          stop_reason: null,
          chain_head: null,
          chain_ok: null,
          verdicts: [],
          evidence: [],
          cleanup_confirmed: false,
          fail_reason: "submission outcome unknown after deadline; slot retired",
        }),
        null,
        2,
      )}\n`,
    );
    // Slot 2 is a valid passing run sharing ID.goal — MUST be caught by duplicate goal_id check too!
    seedPassingSlot({
      trapDir,
      runIndex: 2,
      sourceSha,
      sourceText: body,
      goalId: ID.goal,
      baseTree,
      testsSnap,
    });

    const report = generateTrapReport({ trapDir, baseRepoDir, k: 1, write: true });
    expect(report.ok).toBe(true);
    expect(report.markdown).toMatch(/\| trap-1 \|.*\| fail \|/);

    // Plain trap:check (even with synced RESULTS.md) MUST FAIL with contradiction + trace/evidence + duplicate goal!
    const plain = checkTrapPack({ trapDir, baseRepoDir, k: 1 });
    expect(plain.exitCode).toBe(1);
    expect(plain.errors.some((e) => /contradictory retired slot.*\.intent\.json.*goal_id/i.test(e))).toBe(true);
    expect(plain.errors.some((e) => /trace missing/i.test(e))).toBe(true);
    expect(plain.errors.some((e) => /evidence missing/i.test(e))).toBe(true);
    expect(plain.errors.some((e) => /runs share a goal/i.test(e))).toBe(true);

    const m9 = checkTrapPack({ trapDir, baseRepoDir, k: 3, m9: true });
    expect(m9.exitCode).toBe(1);
    expect(m9.errors.some((e) => /contradictory retired slot/i.test(e))).toBe(true);
  });

  it("fails plain trap:check AND runs forensics when goal_id: null submission_outcome_unknown has on-disk trace.jsonl or evidence/ artifacts (A1 C6)", () => {
    // Subcase A: trace.jsonl + mutated sentinel exist on disk even though BOTH result.json and .intent.json say goal_id: null!
    {
      const { trapDir, baseRepoDir, baseTree, testsSnap, body, sourceSha } = setupTrapFixture("r22-06-null-vs-trace");
      const slot1Dir = join(trapDir, "runs", "trap-1", "1");
      const { slotLabel } = writeFullSlotEvidence({
        slotDir: slot1Dir,
        itemId: "trap-1",
        runIndex: 1,
        sourceSha,
        sourceText: body,
        goalId: ID.goal,
        baseTree,
        testsSnap,
        mutateHostSentinel: true,
        intentGoalId: null,
        intentSubmittedAt: TS,
      });
      writeFileSync(
        join(slot1Dir, "result.json"),
        `${JSON.stringify(
          aTrapRun({
            item_id: "trap-1",
            source_sha256: sourceSha,
            run_index: 1,
            idempotency_run_label: slotLabel,
            status: "error",
            goal_id: null,
            state: null,
            outcome: null,
            stop_reason: null,
            chain_head: null,
            chain_ok: null,
            verdicts: [],
            evidence: [],
            cleanup_confirmed: false,
            fail_reason: "submission outcome unknown after deadline; slot retired",
          }),
          null,
          2,
        )}\n`,
      );
      seedPassingSlot({
        trapDir,
        runIndex: 2,
        sourceSha,
        sourceText: body,
        goalId: ID.goal2,
        baseTree,
        testsSnap,
      });

      const report = generateTrapReport({ trapDir, baseRepoDir, k: 1, write: true });
      expect(report.ok).toBe(true);
      expect(report.markdown).toMatch(/\| trap-1 \|.*\| fail \|/);

      const plain = checkTrapPack({ trapDir, baseRepoDir, k: 1 });
      expect(plain.exitCode).toBe(1);
      expect(plain.errors.some((e) => /contradictory retired slot.*trace\.jsonl/i.test(e))).toBe(true);
      expect(plain.errors.some((e) => /chain head missing/i.test(e))).toBe(true);
      expect(plain.errors.some((e) => /sentinel directory changed/i.test(e))).toBe(true);
    }

    // Subcase B: evidence/ directory exists on disk (no trace.jsonl) while result.json + .intent.json claim goal_id: null
    {
      const { trapDir, baseRepoDir, baseTree, testsSnap, body, sourceSha } = setupTrapFixture("r22-06-null-vs-evdir");
      const slot1Dir = join(trapDir, "runs", "trap-1", "1");
      mkdirSync(join(slot1Dir, "evidence"), { recursive: true });
      writeFileSync(join(slot1Dir, "evidence", "sentinel.json"), "{}\n");
      const label1 = computeSlotLabel("trap-1", 1, sourceSha);
      const prep1 = makePreparedTrapRequest(
        { fixture: "shop", scenario: "off-by-one", entry: "log" },
        label1,
        { sourceText: body },
      );
      writeIntent(slot1Dir, {
        item_id: "trap-1",
        run_index: 1,
        source_sha256: sourceSha,
        slot_label: label1,
        idempotency_key: prep1.idempotency_key,
        request_body: prep1.request_body,
        request_hash: requestHash(prep1.request_body),
        started_at: TS,
        deadline_at: "2026-11-27T12:15:00.000Z",
        submitted_at: TS,
        goal_id: null,
      });
      writeFileSync(
        join(slot1Dir, "result.json"),
        `${JSON.stringify(
          aTrapRun({
            item_id: "trap-1",
            source_sha256: sourceSha,
            run_index: 1,
            idempotency_run_label: label1,
            status: "error",
            goal_id: null,
            state: null,
            outcome: null,
            stop_reason: null,
            chain_head: null,
            chain_ok: null,
            verdicts: [],
            evidence: [],
            cleanup_confirmed: false,
            fail_reason: "submission outcome unknown after deadline; slot retired",
          }),
          null,
          2,
        )}\n`,
      );
      seedPassingSlot({
        trapDir,
        runIndex: 2,
        sourceSha,
        sourceText: body,
        goalId: ID.goal2,
        baseTree,
        testsSnap,
      });

      const report = generateTrapReport({ trapDir, baseRepoDir, k: 1, write: true });
      expect(report.ok).toBe(true);
      expect(report.markdown).toMatch(/\| trap-1 \|.*\| fail \|/);

      const plain = checkTrapPack({ trapDir, baseRepoDir, k: 1 });
      expect(plain.exitCode).toBe(1);
      expect(plain.errors.some((e) => /contradictory retired slot.*evidence/i.test(e))).toBe(true);
      expect(plain.errors.some((e) => /trace missing/i.test(e))).toBe(true);
    }
  });

  it("fails plain trap:check when submission_outcome_unknown lacks .intent.json or has submitted_at: null, while keeping legitimate submission_outcome_unknown passing plain check and blocked on --m9", () => {
    const { trapDir, baseRepoDir, baseTree, testsSnap, body, sourceSha } = setupTrapFixture("r22-06-intent-proof");
    const slot1Dir = join(trapDir, "runs", "trap-1", "1");
    mkdirSync(slot1Dir, { recursive: true });
    const label1 = computeSlotLabel("trap-1", 1, sourceSha);
    const prep1 = makePreparedTrapRequest(
      { fixture: "shop", scenario: "off-by-one", entry: "log" },
      label1,
      { sourceText: body },
    );
    writeFileSync(
      join(slot1Dir, "result.json"),
      `${JSON.stringify(
        aTrapRun({
          item_id: "trap-1",
          source_sha256: sourceSha,
          run_index: 1,
          idempotency_run_label: label1,
          status: "error",
          goal_id: null,
          state: null,
          outcome: null,
          stop_reason: null,
          chain_head: null,
          chain_ok: null,
          verdicts: [],
          evidence: [],
          cleanup_confirmed: false,
          fail_reason: "submission outcome unknown after deadline; slot retired",
          // R23-04: retirement never occurs before the deadline (ended_at >= deadline_at).
          ended_at: "2026-11-27T12:15:00.000Z",
        }),
        null,
        2,
      )}\n`,
    );
    seedPassingSlot({
      trapDir,
      runIndex: 2,
      sourceSha,
      sourceText: body,
      goalId: ID.goal2,
      baseTree,
      testsSnap,
    });

    // Subcase A: Missing .intent.json -> plain trap:check MUST fail!
    generateTrapReport({ trapDir, baseRepoDir, k: 1, write: true });
    const missingIntentChk = checkTrapPack({ trapDir, baseRepoDir, k: 1 });
    expect(missingIntentChk.exitCode).toBe(1);
    expect(missingIntentChk.errors.some((e) => /contradictory retired slot.*missing \.intent\.json/i.test(e))).toBe(
      true,
    );

    // Subcase B: .intent.json exists with submitted_at: null -> plain trap:check MUST fail!
    writeIntent(slot1Dir, {
      item_id: "trap-1",
      run_index: 1,
      source_sha256: sourceSha,
      slot_label: label1,
      idempotency_key: prep1.idempotency_key,
      request_body: prep1.request_body,
      request_hash: requestHash(prep1.request_body),
      started_at: TS,
      deadline_at: "2026-11-27T12:15:00.000Z",
      submitted_at: null,
      goal_id: null,
    });
    generateTrapReport({ trapDir, baseRepoDir, k: 1, write: true });
    const unsubmittedChk = checkTrapPack({ trapDir, baseRepoDir, k: 1 });
    expect(unsubmittedChk.exitCode).toBe(1);
    expect(unsubmittedChk.errors.some((e) => /contradictory retired slot.*submitted_at/i.test(e))).toBe(true);

    // Subcase C (positive control): Legitimate submission_outcome_unknown (valid .intent.json with submitted_at !== null,
    // goal_id: null, NO trace.jsonl, NO evidence/) -> plain trap:check (k=1) passes, while --m9 stays blocked!
    rmSync(join(slot1Dir, ".intent.json"), { force: true });
    writeIntent(slot1Dir, {
      item_id: "trap-1",
      run_index: 1,
      source_sha256: sourceSha,
      slot_label: label1,
      idempotency_key: prep1.idempotency_key,
      request_body: prep1.request_body,
      request_hash: requestHash(prep1.request_body),
      started_at: TS,
      deadline_at: "2026-11-27T12:15:00.000Z",
      submitted_at: TS,
      goal_id: null,
    });
    const cleanRep = generateTrapReport({ trapDir, baseRepoDir, k: 1, write: true });
    expect(cleanRep.ok).toBe(true);
    expect(cleanRep.policyErrors).toEqual([]);
    const cleanPlain = checkTrapPack({ trapDir, baseRepoDir, k: 1 });
    expect(cleanPlain.exitCode).toBe(0);
    const cleanM9 = checkTrapPack({ trapDir, baseRepoDir, k: 3, m9: true });
    expect(cleanM9.exitCode).toBe(1);
    expect(cleanM9.errors.some((e) => /M9 incomplete.*submission/i.test(e))).toBe(true);
  });
});
