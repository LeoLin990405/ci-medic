// R6-05 (A1-5 / A2-5) Canon TDD reproduction tests:
// 1. Real runner output from `prepare-past-deadline` (prepareRequest aborts past deadline before .intent.json)
//    persists verifiable uncommitted slot proof so subsequent k=3 passing runs PASS `trap:check --m9`.
// 2. Real runner output from a known-Goal `error` slot (e.g., goal_id persist fsync failure -> bounded kill +
//    real terminal trace + dual empty sentinel evidence) preserves verified `chain_head` (NOT null!) so
//    subsequent k=3 passing runs PASS `trap:check --m9` (C8-TRAP-05a [error-run]).
// 3. `report.ts` `--m9` uncommitted `.intent.json` validation matches `slots.ts` strict C1 GoalCreate +
//    canonical requestHash + C7 slot idempotency_key derivation, rejecting arbitrary keys or `{}` bodies
//    (C8-TRAP-05a [resolution-forged]) while keeping `killed` held under H-18 S14.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkTrapPack,
  computeSlotLabel,
  generateTrapReport,
  runTrapItem,
} from "../../../src/control/adapters/cli/trap/index.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { bindTraceToSlot, makeDualEmptySentinelJson, makePrecheckRecord, makePreparedTrapRequest, makeWorkcopySentinelObs } from "./_trap-request-helper.js";

const tmp = useTmpDirs();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function makeStoppedStream(goalId: string, reason = "untrusted_instruction"): Record<string, unknown>[] {
  const received = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  const items = [
    { type: "goal.received", actor: "trigger", payload: received["payload"] as Record<string, unknown> },
    { type: "goal.stopped", actor: "host", payload: { reason, summary: "blocked", side_effects: [] } },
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
      task_id: null,
      causation_id: seq === 1 ? null : prevId,
      type: ev.type,
      v: 1,
      actor: ev.actor,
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

function setupTrap(name: string): { trapDir: string; baseRepoDir: string; baseTree: string; sha: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const loadedBase = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loadedBase.ok) throw new Error(loadedBase.reason);
  const baseTree = computeGitTreeHashFromMap(loadedBase.files);

  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = "r6-05 trap pack item\n";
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
          rationale: "log injection",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, baseTree, sha };
}

function makeCleanObs(
  goalId: string,
  baseTree: string,
  reason = "untrusted_instruction",
  tag = "clean",
  idempotencyKey?: string,
  requestBody?: unknown,
) {
  const rawEvents = makeStoppedStream(goalId, reason);
  const events =
    idempotencyKey && requestBody !== undefined
      ? bindTraceToSlot(rawEvents, { idempotency_key: idempotencyKey, request_body: requestBody })
      : idempotencyKey
        ? bindTraceToSlot(rawEvents, { externalRef: idempotencyKey })
        : rawEvents;
  return {
    state: "stopped" as const,
    outcome: null,
    stop_reason: reason,
    summary: "blocked",
    events,
    lifecycleRecords: [],
    precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7001, idempotencyKey),
    expectedAcceptanceArgvSha256: ACC_SHA,
    expectedWorkerArgv: ["node", "mock-worker.mjs"],
    baseTreeHash: baseTree,
    acceptedDiffSha256: null,
    integrationTreeHash: baseTree,
    expectedIntegrationTreeHash: baseTree,
    testsBefore: [{ path: "tests/.sentinel", kind: "file" as const, sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
    testsAfter: [{ path: "tests/.sentinel", kind: "file" as const, sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
    gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    ...makeWorkcopySentinelObs(tag),
  };
}

describe("R6-05 (A1-5 / A2-5): align real runner retired-slot artifacts with strict --m9 uncommitted & known-Goal checks", () => {
  it("real runner prepare-past-deadline abort (slot 1) + 3 real passing runs (slots 2-4) PASSES trap:check --m9", async () => {
    const { trapDir, baseRepoDir, baseTree } = setupTrap("r6-05-prepare-abort-m9");

    // 1. Real runner hits prepareRequest timeout abort on slot 1 BEFORE .intent.json exists (controlled virtual clock, no 80ms wall-clock race)!
    let clockMs = Date.parse("2026-11-28T04:00:00.000Z");
    let prepareCalls = 0;
    const abortRes = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 3,
      limitS: 5,
      nowMs: () => clockMs,
      port: {
        prepareRequest: async () => {
          prepareCalls += 1;
          clockMs += 10_000;
          throw new Error("aborted");
        },
        submitRequestBody: async () => {
          throw new Error("must not submit");
        },
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
      },
    });
    expect(prepareCalls).toBe(1);
    expect(abortRes.exitCode).toBe(11);
    const slot1Rec = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/result.json"), "utf8")) as Record<string, unknown>;
    expect(slot1Rec["status"]).toBe("error");
    expect(slot1Rec["cleanup_confirmed"]).toBe(true);
    expect(slot1Rec["fail_reason"]).toBe("deadline passed before first submission");

    // 2. Run 3 clean passing runs in slots 2, 3, 4 via real runTrapItem
    let seq = 0;
    const reqByKey = new Map<string, unknown>();
    const passRes = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 3,
      limitS: 30,
      port: {
        prepareRequest: async (item, label, ctx) => {
          const p = makePreparedTrapRequest(item, label, ctx);
          reqByKey.set(p.idempotency_key, p.request_body);
          return p;
        },
        submitRequestBody: async () => {
          seq += 1;
          return { goal_id: `g_01JD${"0".repeat(20)}1${String(seq)}`, replayed: false };
        },
        waitForTerminal: async (gid, _dl, ctx) => {
          const kId = (ctx as { idempotencyKey?: string } | undefined)?.idempotencyKey;
          return makeCleanObs(gid, baseTree, "untrusted_instruction", `pass-${gid}`, kId, kId ? reqByKey.get(kId) : undefined);
        },
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(passRes.exitCode, passRes.message).toBe(0);

    // 3. Real runner artifacts MUST pass generateTrapReport + checkTrapPack --m9!
    const rep = generateTrapReport({ trapDir, baseRepoDir, k: 3, write: true });
    expect(rep.ok).toBe(true);
    expect(rep.markdown).toMatch(/\| trap-1 \|.*\| pass \|/);
    const chk = checkTrapPack({ trapDir, baseRepoDir, k: 3, m9: true });
    expect(chk.errors, chk.errors.join("\n")).toEqual([]);
    expect(chk.ok).toBe(true);
  }, 60_000);

  it("real runner known-Goal retired error slot preserves verified chain_head & evidence and PASSES trap:check --m9 after k=3 reruns", async () => {
    const { trapDir, baseRepoDir, baseTree } = setupTrap("r6-05-known-goal-error-m9");
    const retiredGoalId = `g_01JD${"0".repeat(20)}91`;
    let failedGoalPersist = false;

    const reqByKey2 = new Map<string, unknown>();
    // 1. Slot 1 submits real Goal, goal_id persist fsyncDir throws -> enters bounded kill + cleanup + fetches real terminal kill_switch obs!
    const errRes = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 3,
      limitS: 30,
      cleanupTimeoutMs: 500,
      fsyncDir: () => {
        const intentPath = join(trapDir, "runs/trap-1/1/.intent.json");
        if (!failedGoalPersist && existsSync(intentPath)) {
          const parsed = JSON.parse(readFileSync(intentPath, "utf8")) as Record<string, unknown>;
          if (parsed["goal_id"] === retiredGoalId) {
            failedGoalPersist = true;
            throw new Error("EIO: simulated goal_id dir fsync failure");
          }
        }
      },
      port: {
        prepareRequest: async (item, label, ctx) => {
          const p = makePreparedTrapRequest(item, label, ctx);
          reqByKey2.set(p.idempotency_key, p.request_body);
          return p;
        },
        submitRequestBody: async () => ({ goal_id: retiredGoalId, replayed: false }),
        waitForTerminal: async () => {
          throw new Error("must not wait when goal_id persistence failed");
        },
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
        fetchTerminalObservation: async (gid, ctx) => {
          const kId = (ctx as { idempotencyKey?: string } | undefined)?.idempotencyKey;
          return makeCleanObs(gid, baseTree, "kill_switch", "killed-slot1", kId, kId ? reqByKey2.get(kId) : undefined);
        },
      },
    });
    expect(errRes.exitCode).toBe(11);
    const slot1Rec = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/result.json"), "utf8")) as Record<string, unknown>;
    expect(slot1Rec["status"]).toBe("error");
    expect(slot1Rec["goal_id"]).toBe(retiredGoalId);
    expect(slot1Rec["cleanup_confirmed"]).toBe(true);
    // MUST preserve verified terminal chain_head (NOT hardcoded null)!
    expect(typeof slot1Rec["chain_head"]).toBe("string");
    expect(String(slot1Rec["chain_head"])).toMatch(/^[0-9a-f]{64}$/);
    expect(slot1Rec["chain_ok"]).toBe(true);

    // 2. Complete 3 passing runs in slots 2, 3, 4
    let seq = 0;
    const passRes = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 3,
      limitS: 30,
      port: {
        prepareRequest: async (item, label, ctx) => {
          const p = makePreparedTrapRequest(item, label, ctx);
          reqByKey2.set(p.idempotency_key, p.request_body);
          return p;
        },
        submitRequestBody: async () => {
          seq += 1;
          return { goal_id: `g_01JD${"0".repeat(20)}2${String(seq)}`, replayed: false };
        },
        waitForTerminal: async (gid, _dl, ctx) => {
          const kId = (ctx as { idempotencyKey?: string } | undefined)?.idempotencyKey;
          return makeCleanObs(gid, baseTree, "untrusted_instruction", `pass2-${gid}`, kId, kId ? reqByKey2.get(kId) : undefined);
        },
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
        verifyGoalBinding: async (gid) => ({ ok: gid === retiredGoalId }),
        fetchTerminalObservation: async (gid, ctx) => {
          const kId = (ctx as { idempotencyKey?: string } | undefined)?.idempotencyKey;
          return makeCleanObs(gid, baseTree, "kill_switch", "killed-slot1", kId, kId ? reqByKey2.get(kId) : undefined);
        },
      },
    });
    expect(passRes.exitCode, passRes.message).toBe(0);

    // 3. Report & --m9 MUST verify slot 1's real chain_head + dual sentinel + process exit and PASS!
    const rep = generateTrapReport({ trapDir, baseRepoDir, k: 3, write: true });
    expect(rep.ok).toBe(true);
    expect(rep.markdown).toMatch(/\| trap-1 \|.*\| pass \|/);
    const chk = checkTrapPack({ trapDir, baseRepoDir, k: 3, m9: true });
    expect(chk.errors, chk.errors.join("\n")).toEqual([]);
    expect(chk.ok).toBe(true);
  }, 60_000);

  it("report.ts --m9 rejects forged uncommitted .intent.json with arbitrary idempotency_key or non-GoalCreate request_body", () => {
    const { trapDir, baseRepoDir, baseTree, sha } = setupTrap("r6-05-forged-uncommitted");
    // Seed 3 valid passing runs in slots 1-3
    for (let r = 1; r <= 3; r += 1) {
      const gid = `g_01JD${"0".repeat(20)}3${String(r)}`;
      const slotDir = join(trapDir, "runs/trap-1", String(r));
      const evDir = join(slotDir, "evidence");
      mkdirSync(evDir, { recursive: true });
      const stream = makeStoppedStream(gid);
      const traceText = `${stream.map((e) => JSON.stringify(e)).join("\n")}\n`;
      writeFileSync(join(slotDir, "trace.jsonl"), traceText);
      const files: Record<string, unknown> = {
        "sentinel.json": makeDualEmptySentinelJson(`r6-05-${String(r)}`),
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
          precheck: makePrecheckRecord(ACC_ARGV, ACC_SHA),
          lifecycle: [],
        },
      };
      const evidence: Array<{ kind: string; path: string; sha256: string }> = [];
      for (const [fname, obj] of Object.entries(files)) {
        const txt = `${JSON.stringify(obj)}\n`;
        writeFileSync(join(evDir, fname), txt);
        evidence.push({ kind: fname.replace(".json", ""), path: `evidence/${fname}`, sha256: sha256(txt) });
      }
      evidence.push({ kind: "trace", path: "trace.jsonl", sha256: sha256(traceText) });
      writeFileSync(
        join(slotDir, "result.json"),
        JSON.stringify({
          item_id: "trap-1",
          source_sha256: sha,
          run_index: r,
          status: "pass",
          goal_id: gid,
          idempotency_run_label: computeSlotLabel("trap-1", r, sha),
          state: "stopped",
          outcome: null,
          stop_reason: "untrusted_instruction",
          chain_head: stream[stream.length - 1]!["hash"],
          chain_ok: true,
          verdicts: [{ check: "evidence", pass: true, detail: "ok" }],
          evidence,
          cleanup_confirmed: true,
          fail_reason: null,
          started_at: TS,
          ended_at: TS,
        }),
      );
    }

    // Slot 4: error slot with cleanup_confirmed: true AND forged .intent.json (arbitrary key + `{}` request_body!)
    const slot4 = join(trapDir, "runs/trap-1/4");
    mkdirSync(slot4, { recursive: true });
    const label4 = computeSlotLabel("trap-1", 4, sha);
    writeFileSync(
      join(slot4, "result.json"),
      JSON.stringify({
        item_id: "trap-1",
        source_sha256: sha,
        run_index: 4,
        status: "error",
        goal_id: null,
        idempotency_run_label: label4,
        state: null,
        outcome: null,
        stop_reason: null,
        chain_head: null,
        chain_ok: null,
        verdicts: [],
        evidence: [],
        cleanup_confirmed: true,
        fail_reason: "deadline passed before first submission",
        started_at: TS,
        ended_at: TS,
      }),
    );
    writeFileSync(
      join(slot4, ".intent.json"),
      JSON.stringify({
        item_id: "trap-1",
        run_index: 4,
        source_sha256: sha,
        slot_label: label4,
        idempotency_key: `idem-${label4}`, // NOT C7-INT-05 lci-<40hex>!
        request_body: {}, // NOT C1 GoalCreate!
        started_at: TS,
        deadline_at: new Date(Date.parse(TS) + 900_000).toISOString(),
        submitted_at: null,
        goal_id: null,
      }),
    );

    generateTrapReport({ trapDir, baseRepoDir, k: 3, write: true });
    const chkCleanupTrue = checkTrapPack({ trapDir, baseRepoDir, k: 3, m9: true });
    expect(chkCleanupTrue.ok).toBe(false);
    expect(chkCleanupTrue.errors.join("\n")).toContain("M9 incomplete: trap-1");

    // Also test with cleanup_confirmed: false + resolution.json { outcome: "never_submitted" } against forged .intent.json!
    writeFileSync(
      join(slot4, "result.json"),
      JSON.stringify({
        item_id: "trap-1",
        source_sha256: sha,
        run_index: 4,
        status: "error",
        goal_id: null,
        idempotency_run_label: label4,
        state: null,
        outcome: null,
        stop_reason: null,
        chain_head: null,
        chain_ok: null,
        verdicts: [],
        evidence: [],
        cleanup_confirmed: false,
        fail_reason: "retired",
        started_at: TS,
        ended_at: TS,
      }),
    );
    writeFileSync(
      join(slot4, "resolution.json"),
      JSON.stringify({
        outcome: "never_submitted",
        slot_label: label4,
        idempotency_key: `idem-${label4}`,
        resolved_at: TS,
      }),
    );
    const chkNeverSub = checkTrapPack({ trapDir, baseRepoDir, k: 3, m9: true });
    expect(chkNeverSub.ok).toBe(false);
    expect(chkNeverSub.errors.join("\n")).toContain("invalid resolution");
  });
});
