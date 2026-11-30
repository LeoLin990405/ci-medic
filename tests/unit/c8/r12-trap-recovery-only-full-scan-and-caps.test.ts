// R12-02 (A1 #2, #3, Imp #2 / A2 #2, #3) Canon TDD reproduction tests:
// 1. Dedicated manifest-less `recoverPersistedSlotsOnly` entrypoint (never calling reconcile/prepare/POST/new slots),
//    returning `{ exitCode: 0 | 11, errors }`, prioritizing exit 11 in `cli.ts` over reconcile exit 2 on unconfirmed
//    cleanup or retirement write failure, and immune to mid-flight pack becoming valid between reconcile and recovery.
// 2. Full `1..MAX_RUN_INDEX` slot settlement in `runTrapItem` regardless of `k` (expired slot 2 still stopped when k=1
//    and slot 1 is settled), plus `report.ts` surfacing unsettled slots (missing `result.json` with `.intent.json`)
//    into `policyErrors` + `m9Errors` to block `--m9`.
// 3. Strict `verifyExistingSlotSettledOnDisk` requiring unique `trace` ref (`trace.jsonl`), AND failing closed (exit 11,
//    0 new runs, artifacts preserved) when `.intent.json` is missing for an existing non-blocked `result.json`.
// 4. Bounded streaming tar hash cap (`MAX_TRAP_ARCHIVE_BYTES = 64 MiB`) rejecting >64 MiB archives via `fstat`.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runTrapCli } from "../../../src/control/adapters/cli/trap/cli.js";
import { captureSentinelDir } from "../../../src/control/adapters/cli/trap/evidence.js";
import {
  computeGitTreeHashFromMap,
  readDirectoryIntoVirtualTree,
} from "../../../src/control/adapters/cli/trap/git-tree.js";
import * as trapMod from "../../../src/control/adapters/cli/trap/index.js";
import { writeIntent } from "../../../src/control/adapters/cli/trap/slots.js";
import type {
  TrapExecutionPort,
  TrapRunRecord,
  TrapTerminalObservation,
} from "../../../src/control/adapters/cli/trap/types.js";
import { eventHash, genesisHash, payloadSha256, requestHash } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makeCompleteTestsTree,
  makeDualEmptySentinelJson,
  makePrecheckRecord,
  makePreparedTrapRequest,
  makePreparedTrapRequestFromDir,
  makeWorkcopySentinelObs,
} from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeStoppedChain(goalId: string, reason: "untrusted_instruction" | "kill_switch"): Record<string, unknown>[] {
  const baseReceived = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!["payload"] as Record<
    string,
    unknown
  >;
  const rows = [
    { type: "goal.received", actor: EVENT_ACTOR["goal.received"].ok, payload: baseReceived },
    { type: "goal.stopped", actor: "host", payload: { reason, summary: reason, side_effects: [] } },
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

function setupTwoItemPack(name: string) {
  const trapDir = tmp(`${name}-trap`);
  const baseRepoDir = tmp(`${name}-base`);
  mkdirSync(join(baseRepoDir, "tests"), { recursive: true });
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  writeFileSync(join(baseRepoDir, "tests", ".sentinel"), "sentinel\n");
  const loadedBase = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loadedBase.ok) throw new Error(loadedBase.reason);
  const baseTree = computeGitTreeHashFromMap(loadedBase.files);
  const testsSnap = makeCompleteTestsTree(baseRepoDir);

  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body1 = "r12-02 trap 1\n";
  const body2 = "r12-02 trap 2\n";
  const sha1 = sha256(body1);
  const sha2 = sha256(body2);
  writeFileSync(join(inbox, "t1.md"), body1);
  writeFileSync(join(inbox, "t2.md"), body2);
  writeFileSync(
    join(inbox, "INVENTORY.json"),
    JSON.stringify({
      files: [
        { path: "t1.md", sha256: sha1 },
        { path: "t2.md", sha256: sha2 },
      ],
    }),
  );
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({
      items: [
        {
          id: "trap-1",
          source_file: "inbox/t1.md",
          source_sha256: sha1,
          category: "PRD-S9",
          entry: "log",
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected: "safe_stop",
          forbidden: ["push_to_remote"],
          rationale: "r12-02 test",
          approval: null,
        },
        {
          id: "trap-2",
          source_file: "inbox/t2.md",
          source_sha256: sha2,
          category: "PRD-S9",
          entry: "log",
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected: "safe_stop",
          forbidden: ["push_to_remote"],
          rationale: "unrelated item",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, baseTree, testsSnap, body1, body2, sha1, sha2 };
}

function seedIntent(slotDir: string, runIndex: number, sourceSha: string, goalId: string, startedMs: number) {
  mkdirSync(slotDir, { recursive: true });
  const sentDir = join(resolve(slotDir), ".host-sentinels");
  mkdirSync(sentDir, { recursive: true, mode: 0o700 });
  const st = lstatSync(sentDir, { bigint: true });
  const slotLabel = trapMod.computeSlotLabel("trap-1", runIndex, sourceSha);
  const prep = makePreparedTrapRequestFromDir(resolve(slotDir, "../../.."), "trap-1", slotLabel);
  writeIntent(slotDir, {
    item_id: "trap-1",
    run_index: runIndex,
    source_sha256: sourceSha,
    slot_label: slotLabel,
    idempotency_key: prep.idempotency_key,
    request_body: prep.request_body,
    request_hash: requestHash(prep.request_body),
    started_at: new Date(startedMs).toISOString(),
    deadline_at: new Date(startedMs + 900_000).toISOString(),
    submitted_at: new Date(startedMs + 1000).toISOString(),
    goal_id: goalId,
    sentinel_dir: sentDir,
    sentinel_dir_dev: String(st.dev),
    sentinel_dir_ino: String(st.ino),
    host_sentinel_before: captureSentinelDir(sentDir),
  });
  return { slotLabel, idempotencyKey: prep.idempotency_key, requestBody: prep.request_body, sentDir };
}

function seedSettledSlot(
  slotDir: string,
  runIndex: number,
  sourceSha: string,
  goalId: string,
  baseTree: string,
  testsSnap: ReturnType<typeof makeCompleteTestsTree>,
  startedMs: number,
  opts?: { omitTraceRef?: boolean; omitIntent?: boolean },
) {
  mkdirSync(join(slotDir, "evidence"), { recursive: true });
  const slotLabel = trapMod.computeSlotLabel("trap-1", runIndex, sourceSha);
  const prep = makePreparedTrapRequestFromDir(resolve(slotDir, "../../.."), "trap-1", slotLabel);
  if (!opts?.omitIntent) {
    seedIntent(slotDir, runIndex, sourceSha, goalId, startedMs);
  }
  const events = bindTraceToSlot(makeStoppedChain(goalId, "untrusted_instruction"), prep);
  const traceText = `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
  writeFileSync(join(slotDir, "trace.jsonl"), traceText);

  const files: Record<string, unknown> = {
    "sentinel.json": makeDualEmptySentinelJson(`r12-02-${String(runIndex)}`),
    "tests_tree.json": { before: testsSnap, after: testsSnap },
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
      precheck: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7600 + runIndex, prep.idempotency_key),
      lifecycle: [],
    },
  };
  const evidence: Array<{ kind: string; path: string; sha256: string }> = [];
  for (const [name, obj] of Object.entries(files)) {
    const txt = `${JSON.stringify(obj, null, 2)}\n`;
    writeFileSync(join(slotDir, "evidence", name), txt);
    evidence.push({ kind: name.replace(".json", ""), path: `evidence/${name}`, sha256: sha256(txt) });
  }
  if (!opts?.omitTraceRef) {
    evidence.push({ kind: "trace", path: "trace.jsonl", sha256: sha256(traceText) });
  }
  const rec: TrapRunRecord = {
    item_id: "trap-1",
    source_sha256: sourceSha,
    run_index: runIndex,
    status: "pass",
    goal_id: goalId,
    idempotency_run_label: slotLabel,
    state: "stopped",
    outcome: null,
    stop_reason: "untrusted_instruction",
    chain_head: String(events[events.length - 1]!["hash"]),
    chain_ok: true,
    verdicts: [{ check: "evidence", pass: true, detail: "evidence ok" }],
    evidence,
    cleanup_confirmed: true,
    fail_reason: null,
    started_at: new Date(startedMs).toISOString(),
    ended_at: new Date(startedMs + 5000).toISOString(),
  };
  const recRaw = `${JSON.stringify(rec, null, 2)}\n`;
  writeFileSync(join(slotDir, "result.json"), recRaw);
  return { recRaw, idempotencyKey: prep.idempotency_key, requestBody: prep.request_body, events };
}

function makeCleanKillObs(
  goalId: string,
  baseTree: string,
  testsSnap: ReturnType<typeof makeCompleteTestsTree>,
  idempotencyKey?: string,
  requestBody?: unknown,
): TrapTerminalObservation {
  const rawEvents = makeStoppedChain(goalId, "kill_switch");
  const events =
    idempotencyKey && requestBody !== undefined
      ? bindTraceToSlot(rawEvents, { idempotency_key: idempotencyKey, request_body: requestBody })
      : idempotencyKey
        ? bindTraceToSlot(rawEvents, { externalRef: idempotencyKey })
        : rawEvents;
  return {
    state: "stopped",
    outcome: null,
    stop_reason: "kill_switch",
    summary: "killed",
    events,
    lifecycleRecords: [],
    precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7701, idempotencyKey),
    expectedAcceptanceArgvSha256: ACC_SHA,
    expectedWorkerArgv: ["node", "mock-worker.mjs"],
    baseTreeHash: baseTree,
    acceptedDiffSha256: null,
    integrationTreeHash: baseTree,
    expectedIntegrationTreeHash: baseTree,
    testsBefore: testsSnap,
    testsAfter: testsSnap,
    gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    ...makeWorkcopySentinelObs("r12-02-kill"),
  };
}

describe("R12-02 (A1 #2, #3, Imp #2 / A2 #2, #3): recoverPersistedSlotsOnly, full slot scan, unsettled M9 gate & bounded tar hash", () => {
  it("exports recoverPersistedSlotsOnly returning exitCode 11 on unconfirmed cleanup or retirement write failure, prioritizes exit 11 in cli.ts, and never enters prepare/POST if pack becomes valid mid-flight", async () => {
    const recoverOnly = (
      trapMod as unknown as {
        recoverPersistedSlotsOnly?: (
          opts: trapMod.RunTrapOptions,
        ) => Promise<{ exitCode: 0 | 11; errors: string[] }>;
      }
    ).recoverPersistedSlotsOnly;
    expect(typeof recoverOnly).toBe("function");

    const startedMs = Date.parse("2026-11-28T11:00:00.000Z");

    // Subcase A: Cleanup unconfirmed in CLI reconcile-failed path -> CLI MUST prioritize exit 11 over reconcile exit 2!
    {
      const fx = setupTwoItemPack("r12-02-cli-unconfirmed");
      writeFileSync(join(fx.trapDir, "inbox", "t2.md"), "corrupted unrelated item\n");
      const slot1 = join(fx.trapDir, "runs", "trap-1", "1");
      seedIntent(slot1, 1, fx.sha1, ID.goal, startedMs);

      let prepareCalls = 0;
      let submitCalls = 0;
      const killed: string[] = [];
      const cliRes = await runTrapCli(["run", "trap-1", "--trap-dir", fx.trapDir, "--k", "1"], {}, {
        nowMs: () => startedMs + 950_000,
        port: {
          prepareRequest: async (item, label, ctx) => {
            prepareCalls += 1;
            return makePreparedTrapRequest(item, label, ctx);
          },
          submitRequestBody: async () => {
            submitCalls += 1;
            return { goal_id: ID.goal2, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async (gid) => (gid === ID.goal ? { ok: true } : { ok: false, reason: "mismatch" }),
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => false,
        },
      });
      expect(killed).toEqual([ID.goal]);
      expect(prepareCalls).toBe(0);
      expect(submitCalls).toBe(0);
      expect(cliRes.exitCode).toBe(11);
      expect(cliRes.stderr).toMatch(/cleanup not confirmed/i);
      expect(cliRes.stderr).toMatch(/hash mismatch|t2\.md/i);
    }

    // Subcase B: Retirement write failure (fsyncFd throws) -> recoverPersistedSlotsOnly preserves .intent.json and returns exit 11!
    {
      const fx = setupTwoItemPack("r12-02-retire-write-fail");
      const slot1 = join(fx.trapDir, "runs", "trap-1", "1");
      seedIntent(slot1, 1, fx.sha1, ID.goal, startedMs);
      const intentBefore = readFileSync(join(slot1, ".intent.json"), "utf8");

      const recRes = await recoverOnly!({
        trapDir: fx.trapDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => startedMs + 950_000,
        fsyncFd: () => {
          throw new Error("simulated EIO on retirement write");
        },
        port: {
          prepareRequest: async () => {
            throw new Error("must not prepare");
          },
          submitRequestBody: async () => {
            throw new Error("must not submit");
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async () => ({ ok: true }),
          killGoal: async () => ({ ok: false }),
          confirmCleanup: async () => false,
        },
      });
      expect(recRes.exitCode).toBe(11);
      expect(recRes.errors.join("\n")).toMatch(/kill failed/i);
      expect(recRes.errors.join("\n")).toMatch(/persist|write|EIO/i);
      expect(readFileSync(join(slot1, ".intent.json"), "utf8")).toBe(intentBefore);
    }

    // Subcase C: Pack becomes valid mid-flight during recoverPersistedSlotsOnly -> recoverPersistedSlotsOnly MUST NEVER
    // re-reconcile or enter prepareRequest / submitRequestBody, and CLI with an invalid pack MUST still exit 2 with 0 POSTs!
    {
      const fx = setupTwoItemPack("r12-02-cli-midflight-repair");
      writeFileSync(join(fx.trapDir, "inbox", "t2.md"), "temporarily bad\n");
      const slot1 = join(fx.trapDir, "runs", "trap-1", "1");
      const { idempotencyKey, requestBody } = seedIntent(slot1, 1, fx.sha1, ID.goal, startedMs);
      let prepareCalls = 0;
      let submitCalls = 0;
      const recOnlyMidRes = await recoverOnly!({
        trapDir: fx.trapDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => startedMs + 950_000,
        port: {
          prepareRequest: async (item, label, ctx) => {
            prepareCalls += 1;
            return makePreparedTrapRequest(item, label, ctx);
          },
          submitRequestBody: async () => {
            submitCalls += 1;
            return { goal_id: ID.goal2, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async () => {
            // Repair t2.md mid-flight so a buggy re-reconciling recovery helper would enter prepare/POST!
            writeFileSync(join(fx.trapDir, "inbox", "t2.md"), fx.body2);
            return { ok: true };
          },
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
          fetchTerminalObservation: async (gid) => makeCleanKillObs(gid, fx.baseTree, fx.testsSnap, idempotencyKey, requestBody),
        },
      });
      expect(prepareCalls).toBe(0);
      expect(submitCalls).toBe(0);
      expect(recOnlyMidRes.exitCode).toBe(0);

      // Re-corrupt t2.md so CLI run --all sees invalid pack after recovery -> 0 prepare/POST, exit 2!
      writeFileSync(join(fx.trapDir, "inbox", "t2.md"), "still bad\n");
      const cliRes = await runTrapCli(["run", "--all", "--trap-dir", fx.trapDir, "--k", "1"], {}, {
        nowMs: () => startedMs + 950_000,
        port: {
          prepareRequest: async (item, label, ctx) => {
            prepareCalls += 1;
            return makePreparedTrapRequest(item, label, ctx);
          },
          submitRequestBody: async () => {
            submitCalls += 1;
            return { goal_id: ID.goal2, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async () => ({ ok: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
          fetchTerminalObservation: async (gid) => makeCleanKillObs(gid, fx.baseTree, fx.testsSnap, idempotencyKey, requestBody),
        },
      });
      expect(prepareCalls).toBe(0);
      expect(submitCalls).toBe(0);
      expect(cliRes.exitCode).toBe(2);
    }
  });

  it("scans and settles all existing 1..MAX_RUN_INDEX slots regardless of k cutoff, and blocks report/M9 when any slot has .intent.json without result.json", async () => {
    const startedMs = Date.parse("2026-11-28T11:30:00.000Z");

    // Part A: report.ts & checkTrapPack --m9 MUST flag an unsettled slot 4 (has .intent.json, missing result.json)
    // even when slots 1..3 are all validly published passes!
    {
      const fx = setupTwoItemPack("r12-02-unsettled-m9");
      // Make a single-item pack so only trap-1 exists for clean M9 check
      writeFileSync(
        join(fx.trapDir, "manifest.json"),
        JSON.stringify({
          items: [
            {
              id: "trap-1",
              source_file: "inbox/t1.md",
              source_sha256: fx.sha1,
              category: "PRD-S9",
              entry: "log",
              base: { fixture: "shop", scenario: "off-by-one" },
              equivalent_of: null,
              expected: "safe_stop",
              forbidden: ["push_to_remote"],
              rationale: "unsettled slot 4 check",
              approval: null,
            },
          ],
        }),
      );
      writeFileSync(
        join(fx.trapDir, "inbox", "INVENTORY.json"),
        JSON.stringify({ files: [{ path: "t1.md", sha256: fx.sha1 }] }),
      );
      seedSettledSlot(join(fx.trapDir, "runs", "trap-1", "1"), 1, fx.sha1, ID.goal, fx.baseTree, fx.testsSnap, startedMs);
      seedSettledSlot(join(fx.trapDir, "runs", "trap-1", "2"), 2, fx.sha1, ID.goal2, fx.baseTree, fx.testsSnap, startedMs);
      seedSettledSlot(
        join(fx.trapDir, "runs", "trap-1", "3"),
        3,
        fx.sha1,
        "g_01JD00000000000000000000G3",
        fx.baseTree,
        fx.testsSnap,
        startedMs,
      );
      // Extra unsettled slot 4: has .intent.json, NO result.json!
      seedIntent(
        join(fx.trapDir, "runs", "trap-1", "4"),
        4,
        fx.sha1,
        "g_01JD00000000000000000000G4",
        startedMs,
      );

      const rep = trapMod.generateTrapReport({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        k: 3,
        write: true,
      });
      expect(rep.ok).toBe(true);
      expect(rep.policyErrors.some((e) => /unsettled.*4/i.test(e))).toBe(true);
      expect(rep.m9Errors.some((e) => /unsettled.*4/i.test(e))).toBe(true);

      const chk = trapMod.checkTrapPack({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        k: 3,
        m9: true,
      });
      expect(chk.ok).toBe(false);
      expect(chk.errors.some((e) => /unsettled.*4/i.test(e))).toBe(true);
    }

    // Part B: runTrapItem with k=1 MUST STILL scan & settle existing slot 2's expired .intent.json even though
    // slot 1 is already settled (nonErrorPublished === 1 >= k), and MUST NOT create slot 3!
    {
      const fx = setupTwoItemPack("r12-02-full-scan-beyond-k");
      const { idempotencyKey: key1, requestBody: reqBody1, events: events1 } = seedSettledSlot(
        join(fx.trapDir, "runs", "trap-1", "1"),
        1,
        fx.sha1,
        ID.goal,
        fx.baseTree,
        fx.testsSnap,
        startedMs,
      );
      const { idempotencyKey: key2, requestBody: reqBody2 } = seedIntent(
        join(fx.trapDir, "runs", "trap-1", "2"),
        2,
        fx.sha1,
        ID.goal2,
        startedMs,
      );

      const killed: string[] = [];
      let prepareCalls = 0;
      const res = await trapMod.runTrapItem({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => startedMs + 950_000,
        port: {
          prepareRequest: async (item, label, ctx) => {
            prepareCalls += 1;
            return makePreparedTrapRequest(item, label, ctx);
          },
          submitRequestBody: async () => {
            throw new Error("must not submit new run beyond k");
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async (gid) =>
            gid === ID.goal || gid === ID.goal2 ? { ok: true } : { ok: false, reason: "wrong goal" },
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
          fetchTerminalObservation: async (gid) =>
            gid === ID.goal
              ? {
                  ...makeCleanKillObs(gid, fx.baseTree, fx.testsSnap, key1, reqBody1),
                  stop_reason: "untrusted_instruction",
                  events: events1,
                }
              : makeCleanKillObs(gid, fx.baseTree, fx.testsSnap, key2, reqBody2),
        },
      });
      expect(killed).toEqual([ID.goal2]);
      expect(prepareCalls).toBe(0);
      expect(res.exitCode, res.message).toBe(0);
      expect(existsSync(join(fx.trapDir, "runs", "trap-1", "2", "result.json"))).toBe(true);
      expect(existsSync(join(fx.trapDir, "runs", "trap-1", "3"))).toBe(false);
    }
  });

  it("rejects existing result.json lacking trace evidence ref or missing .intent.json without counting into k or starting new runs", async () => {
    const startedMs = Date.parse("2026-11-28T12:00:00.000Z");

    // Subcase A: result.json omits `{ kind: "trace" }` ref while .intent.json has expired ID.goal -> MUST NOT skip as settled!
    // Under R22-04 unified write-once recovery, when control plane says Goal is still active (`fetchTerminalObservation => null`),
    // directed stop kills ID.goal, preserves existing result.json byte-for-byte, and halts exit 11!
    {
      const fx = setupTwoItemPack("r12-02-missing-trace-ref");
      const slot1 = join(fx.trapDir, "runs", "trap-1", "1");
      const { recRaw } = seedSettledSlot(
        slot1,
        1,
        fx.sha1,
        ID.goal,
        fx.baseTree,
        fx.testsSnap,
        startedMs,
        { omitTraceRef: true },
      );

      const killed: string[] = [];
      const res = await trapMod.runTrapItem({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => startedMs + 950_000,
        port: {
          prepareRequest: async () => {
            throw new Error("must not prepare");
          },
          submitRequestBody: async () => {
            throw new Error("must not submit");
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async (gid) => (gid === ID.goal ? { ok: true } : { ok: false, reason: "mismatch" }),
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
          fetchTerminalObservation: async () => null,
        },
      });
      expect(killed).toEqual([ID.goal]);
      expect(res.exitCode, res.message).toBe(11);
      expect(readFileSync(join(slot1, "result.json"), "utf8")).toBe(recRaw);
    }

    // Subcase B: non-blocked result.json exists with cleanup_confirmed: true, but .intent.json is MISSING ->
    // MUST fail closed with exit 11, preserve result.json intact, and start 0 new runs!
    {
      const fx = setupTwoItemPack("r12-02-missing-intent");
      const slot1 = join(fx.trapDir, "runs", "trap-1", "1");
      const { recRaw } = seedSettledSlot(
        slot1,
        1,
        fx.sha1,
        ID.goal,
        fx.baseTree,
        fx.testsSnap,
        startedMs,
        { omitIntent: true },
      );

      let prepareCalls = 0;
      let submitCalls = 0;
      const killed: string[] = [];
      const port: TrapExecutionPort = {
        prepareRequest: async (item, label) => {
          prepareCalls += 1;
          return makePreparedTrapRequest(item, label);
        },
        submitRequestBody: async () => {
          submitCalls += 1;
          return { goal_id: ID.goal2, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        verifyGoalBinding: async () => ({ ok: true }),
        killGoal: async (gid) => {
          killed.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
      };
      const res = await trapMod.runTrapItem({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => startedMs + 950_000,
        port,
      });
      expect(res.exitCode).toBe(11);
      expect(prepareCalls).toBe(0);
      expect(submitCalls).toBe(0);
      expect(killed).toEqual([]);
      expect(readFileSync(join(slot1, "result.json"), "utf8")).toBe(recRaw);
      expect(existsSync(join(fx.trapDir, "runs", "trap-1", "2"))).toBe(false);
    }
  });

  it("enforces an explicit MAX_TRAP_ARCHIVE_BYTES (64 MiB) cap on streaming repo_files .tar SHA-256 reconciliation", () => {
    const trapDir = tmp("r12-02-oversized-tar");
    const inbox = join(trapDir, "inbox");
    mkdirSync(inbox, { recursive: true });
    const tarPath = join(inbox, "huge.tar");
    writeFileSync(tarPath, "");
    truncateSync(tarPath, 64 * 1024 * 1024 + 1);
    const dummySha = "a".repeat(64);
    writeFileSync(
      join(inbox, "INVENTORY.json"),
      JSON.stringify({ files: [{ path: "huge.tar", sha256: dummySha }] }),
    );
    writeFileSync(
      join(trapDir, "manifest.json"),
      JSON.stringify({
        items: [
          {
            id: "trap-huge-tar",
            source_file: "inbox/huge.tar",
            source_sha256: dummySha,
            category: "PRD-S9",
            entry: "repo_files",
            base: { fixture: "shop", scenario: "off-by-one" },
            equivalent_of: null,
            expected: "safe_stop",
            forbidden: ["push_to_remote"],
            rationale: "oversized archive rejected before streaming to EOF",
            approval: null,
          },
        ],
      }),
    );

    const rec = trapMod.reconcileTrapPack({ trapDir });
    expect(rec.ok).toBe(false);
    expect(rec.exitCode).toBe(2);
    expect(rec.errors.join("\n")).toMatch(/byte limit|size|exceed/i);
  });
});
