// R13-03 (A1 #3 / A2 #1, #2) Canon TDD reproduction tests:
// 1. Obligation-first recovery BEFORE full-pack reconcile scan in `cli.ts` (`--validate-only` stays read-only)
//    AND clean `try/catch` handling of `EACCES` / unreadable dirs in `reconcile.ts` (`listEquivalentFiles`).
// 2. Strict two-pass execution in `runTrapItem`: Pass 1 settles/stops ALL existing 1..MAX_RUN_INDEX slots
//    BEFORE Pass 2 allocates/prepares/submits any new slot (covering missing/empty slot 1 + overdue slot 2
//    with k=1, AND slot 1 failing in Pass 2 after overdue slot 2 was already stopped in Pass 1 with k=2).
// 3. No silent `continue` / `exitCode: 0` in `recoverPersistedSlotsOnly` on busy slot lock, corrupt/unreadable
//    `.intent.json` in an unsettled slot, or overdue lost-response `[over-limit-unknown]` (`submitted_at !== null`,
//    `goal_id: null`, `now >= deadline_at` -> preserves `.intent.json`, publishes retired `status: "error"`,
//    `goal_id: null`, `cleanup_confirmed: false`, 0 POSTs, 0 kills, exits 11, preserving H-18 S13 hold).
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runTrapCli } from "../../../src/control/adapters/cli/trap/cli.js";
import { captureSentinelDir } from "../../../src/control/adapters/cli/trap/evidence.js";
import {
  computeGitTreeHashFromMap,
  readDirectoryIntoVirtualTree,
} from "../../../src/control/adapters/cli/trap/git-tree.js";
import {
  acquireSlotLock,
  computeSlotLabel,
  reconcileTrapPack,
  recoverPersistedSlotsOnly,
  runTrapItem,
  writeIntent,
} from "../../../src/control/adapters/cli/trap/index.js";
import type { TrapRunRecord, TrapTerminalObservation } from "../../../src/control/adapters/cli/trap/types.js";
import { eventHash, genesisHash, payloadSha256, requestHash } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makeCompleteTestsTree,
  makePrecheckRecord,
  makePreparedTrapRequest,
  makePreparedTrapRequestFromDir,
  makeWorkcopySentinelObs,
} from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeStoppedChain(goalId: string, reason: "kill_switch" | "untrusted_instruction"): Record<string, unknown>[] {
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

function setupOneItemPack(name: string) {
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
  const body = `r13-03 trap body ${name}\n`;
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
          rationale: "r13-03 obligation-first recovery",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, baseTree, testsSnap, body, sha };
}

function seedIntent(
  trapDir: string,
  runIndex: number,
  sourceSha: string,
  goalId: string | null,
  startedMs: number,
  opts?: { submittedAt?: string | null },
) {
  const slotDir = join(trapDir, "runs", "trap-1", String(runIndex));
  mkdirSync(slotDir, { recursive: true });
  const sentDir = join(resolve(slotDir), ".host-sentinels");
  mkdirSync(sentDir, { recursive: true, mode: 0o700 });
  const st = lstatSync(sentDir, { bigint: true });
  const slotLabel = computeSlotLabel("trap-1", runIndex, sourceSha);
  const prep = makePreparedTrapRequestFromDir(trapDir, "trap-1", slotLabel);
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
    submitted_at: opts?.submittedAt !== undefined ? opts.submittedAt : new Date(startedMs + 1000).toISOString(),
    goal_id: goalId,
    sentinel_dir: sentDir,
    sentinel_dir_dev: String(st.dev),
    sentinel_dir_ino: String(st.ino),
    host_sentinel_before: captureSentinelDir(sentDir),
  });
  return { slotDir, slotLabel, prep };
}

function makeCleanKillObs(
  goalId: string,
  baseTree: string,
  testsSnap: ReturnType<typeof makeCompleteTestsTree>,
  prep: { idempotency_key: string; request_body: unknown },
): TrapTerminalObservation {
  return {
    state: "stopped",
    outcome: null,
    stop_reason: "kill_switch",
    summary: "killed cleanly",
    events: bindTraceToSlot(makeStoppedChain(goalId, "kill_switch"), prep),
    lifecycleRecords: [],
    precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 9601, prep.idempotency_key),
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
    ...makeWorkcopySentinelObs(`r13-03-${goalId}`),
  };
}

describe("R13-03 (A1 #3 / A2 #1, #2): obligation-first recovery before pack scan & new slots, EACCES safety, and unknown-goal overdue retirement", () => {
  it("runs persisted-slot recovery BEFORE reconcileTrapPack in cli.ts (keeping --validate-only read-only) and catches EACCES in equivalents/ without skipping recovery", async () => {
    const startedMs = Date.parse("2026-11-28T13:00:00.000Z");
    const fx = setupOneItemPack("r13-03-eacces-equiv");
    const { slotDir, prep } = seedIntent(fx.trapDir, 1, fx.sha, ID.goal, startedMs);

    // Create an unreadable directory under inbox/equivalents/ (EACCES) — previously threw unhandled out of reconcileTrapPack!
    const lockedEquiv = join(fx.trapDir, "inbox", "equivalents", "locked-sub");
    mkdirSync(lockedEquiv, { recursive: true });
    chmodSync(lockedEquiv, 0o000);
    try {
      // 1. reconcileTrapPack MUST NOT throw unhandled EACCES — returns structured { ok: false, exitCode: 2 }!
      let reconRes: ReturnType<typeof reconcileTrapPack> | undefined;
      expect(() => {
        reconRes = reconcileTrapPack({ trapDir: fx.trapDir });
      }).not.toThrow();
      expect(reconRes?.ok).toBe(false);
      expect(reconRes?.exitCode).toBe(2);

      // 2. `--validate-only` MUST remain strictly read-only (0 verify/kill calls, no result.json written)!
      let validateKills = 0;
      const valRes = await runTrapCli(
        ["run", "--all", "--validate-only", "--trap-dir", fx.trapDir],
        {},
        {
          nowMs: () => startedMs + 950_000,
          port: {
            prepareRequest: async () => {
              throw new Error("must not prepare in --validate-only");
            },
            submitRequestBody: async () => {
              throw new Error("must not submit in --validate-only");
            },
            waitForTerminal: async () => ({ timedOut: true }),
            verifyGoalBinding: async () => ({ ok: true }),
            killGoal: async () => {
              validateKills += 1;
              return { ok: true };
            },
            confirmCleanup: async () => true,
          },
        },
      );
      expect(validateKills).toBe(0);
      expect(valRes.exitCode).toBe(2);
      expect(existsSync(join(slotDir, "result.json"))).toBe(false);

      // 3. Normal `trap run --all` MUST run persisted-slot recovery BEFORE reconcileTrapPack, stopping ID.goal
      //    despite EACCES in inbox/equivalents/, with 0 prepare/POST calls, and exiting 2 for the pack error!
      const killed: string[] = [];
      let prepareCalls = 0;
      const cliRes = await runTrapCli(["run", "--all", "--trap-dir", fx.trapDir, "--k", "1"], {}, {
        nowMs: () => startedMs + 950_000,
        port: {
          prepareRequest: async (item, label, ctx) => {
            prepareCalls += 1;
            return makePreparedTrapRequest(item, label, ctx);
          },
          submitRequestBody: async () => {
            throw new Error("must not submit when pack reconcile fails");
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async (gid) => (gid === ID.goal ? { ok: true } : { ok: false, reason: "mismatch" }),
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
          fetchTerminalObservation: async (gid) => makeCleanKillObs(gid, fx.baseTree, fx.testsSnap, prep),
        },
      });
      expect(killed).toEqual([ID.goal]);
      expect(prepareCalls).toBe(0);
      expect(cliRes.exitCode).toBe(2);
      expect(existsSync(join(slotDir, "result.json"))).toBe(true);
    } finally {
      chmodSync(lockedEquiv, 0o700);
    }

    // 4. Prove strict ordering: even when manifest.json is missing BEFORE recovery, if verifyGoalBinding creates
    //    a marker proving recovery ran BEFORE reconcileTrapPack, recovery executes first regardless of pack state!
    const fxOrder = setupOneItemPack("r13-03-recovery-order");
    const { prep: prepOrder } = seedIntent(fxOrder.trapDir, 1, fxOrder.sha, ID.goal, startedMs);
    // Corrupt manifest.json initially, then verify recovery runs BEFORE reconcile inspects manifest.json!
    writeFileSync(join(fxOrder.trapDir, "manifest.json"), "{ invalid json");
    const orderLog: string[] = [];
    const orderRes = await runTrapCli(["run", "trap-1", "--trap-dir", fxOrder.trapDir, "--k", "1"], {}, {
      nowMs: () => startedMs + 950_000,
      port: {
        prepareRequest: async () => {
          orderLog.push("prepare");
          throw new Error("must not prepare");
        },
        submitRequestBody: async () => {
          orderLog.push("submit");
          throw new Error("must not submit");
        },
        waitForTerminal: async () => ({ timedOut: true }),
        verifyGoalBinding: async () => {
          orderLog.push("recover:verifyGoalBinding");
          return { ok: true };
        },
        killGoal: async (gid) => {
          orderLog.push(`recover:kill:${gid}`);
          return { ok: true };
        },
        confirmCleanup: async () => true,
        fetchTerminalObservation: async (gid) => makeCleanKillObs(gid, fxOrder.baseTree, fxOrder.testsSnap, prepOrder),
      },
    });
    expect(orderLog).toEqual(["recover:verifyGoalBinding", `recover:kill:${ID.goal}`]);
    expect(orderRes.exitCode).toBe(2);
  });

  it("executes runTrapItem in two explicit passes so overdue existing slot 2 is ALWAYS stopped BEFORE missing/empty slot 1 is prepared or submitted (including when slot 1 fails in Pass 2)", async () => {
    const startedMs = Date.parse("2026-11-28T13:30:00.000Z");

    // Subcase A: Slot 1 is MISSING (never created), Slot 2 has overdue known ID.goal2, k=1 ->
    // Pass 1 settles Slot 2 (k=1 now satisfied), Pass 2 allocates 0 new slots (0 prepare, 0 POST, slot 1 not created)!
    {
      const fx = setupOneItemPack("r13-03-twopass-k1");
      const { slotDir: slot2Dir, prep: prep2 } = seedIntent(fx.trapDir, 2, fx.sha, ID.goal2, startedMs);
      let prepareCalls = 0;
      let submitCalls = 0;
      const killed: string[] = [];

      const res = await runTrapItem({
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
            submitCalls += 1;
            return { goal_id: ID.goal, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async (gid) => (gid === ID.goal2 ? { ok: true } : { ok: false, reason: "wrong goal" }),
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
          fetchTerminalObservation: async (gid) => makeCleanKillObs(gid, fx.baseTree, fx.testsSnap, prep2),
        },
      });
      expect(killed).toEqual([ID.goal2]);
      expect(prepareCalls, "Pass 1 satisfied k=1 -> Pass 2 must call prepareRequest 0 times").toBe(0);
      expect(submitCalls, "Pass 1 satisfied k=1 -> Pass 2 must call submitRequestBody 0 times").toBe(0);
      expect(existsSync(join(fx.trapDir, "runs", "trap-1", "1")), "missing slot 1 must NOT be created").toBe(false);
      expect(existsSync(join(slot2Dir, "result.json"))).toBe(true);
      expect(res.exitCode, res.message).toBe(0);
    }

    // Subcase B: Empty pre-existing slot 1 dir + overdue known ID.goal2 in slot 2, k=2, AND slot 1 FAILS
    // during prepareRequest in Pass 2 -> Slot 2 MUST ALREADY have been stopped and published in Pass 1 BEFORE
    // slot 1's prepareRequest ever ran!
    {
      const fx = setupOneItemPack("r13-03-twopass-k2-fail1");
      mkdirSync(join(fx.trapDir, "runs", "trap-1", "1"), { recursive: true }); // empty pre-existing slot 1 dir!
      const { slotDir: slot2Dir, prep: prep2 } = seedIntent(fx.trapDir, 2, fx.sha, ID.goal2, startedMs);
      const sequence: string[] = [];

      const res = await runTrapItem({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 2,
        nowMs: () => startedMs + 950_000,
        port: {
          prepareRequest: async () => {
            sequence.push("prepare:slot1");
            throw new Error("simulated Pass 2 prepare failure on slot 1");
          },
          submitRequestBody: async () => {
            sequence.push("submit");
            return { goal_id: ID.goal, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async (gid) => {
            sequence.push(`verify:${gid}`);
            return gid === ID.goal2 ? { ok: true } : { ok: false, reason: "wrong goal" };
          },
          killGoal: async (gid) => {
            sequence.push(`kill:${gid}`);
            return { ok: true };
          },
          confirmCleanup: async () => true,
          confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
          fetchTerminalObservation: async (gid) => makeCleanKillObs(gid, fx.baseTree, fx.testsSnap, prep2),
        },
      });
      expect(sequence).toEqual([`verify:${ID.goal2}`, `kill:${ID.goal2}`, "prepare:slot1"]);
      expect(res.exitCode).toBe(11);
      const rec2 = JSON.parse(readFileSync(join(slot2Dir, "result.json"), "utf8")) as TrapRunRecord;
      expect(rec2.status).toBe("fail");
      expect(rec2.goal_id).toBe(ID.goal2);
      expect(rec2.cleanup_confirmed).toBe(true);
    }
  });

  it("never silently returns exitCode 0 in recoverPersistedSlotsOnly on busy lock, corrupt .intent.json, or overdue submitted-unknown slot (retires [over-limit-unknown] with cleanup_confirmed=false, 0 POSTs, 0 kills, exit 11)", async () => {
    const startedMs = Date.parse("2026-11-28T14:00:00.000Z");

    // Subcase A: Busy slot lock held by live PID -> recoverPersistedSlotsOnly MUST return exitCode 2 (C8-TRAP-03a [concurrent], NEVER 0)!
    {
      const fx = setupOneItemPack("r13-03-busy-lock");
      const { slotDir } = seedIntent(fx.trapDir, 1, fx.sha, ID.goal, startedMs);
      const heldLock = acquireSlotLock(slotDir, process.pid, () => true);
      expect(heldLock.ok).toBe(true);
      try {
        const recRes = await recoverPersistedSlotsOnly({
          trapDir: fx.trapDir,
          itemId: "trap-1",
          k: 1,
          nowMs: () => startedMs + 950_000,
          pid: process.pid + 1,
          isPidAlive: () => true,
          port: {
            prepareRequest: async () => {
              throw new Error("must not prepare");
            },
            submitRequestBody: async () => {
              throw new Error("must not submit");
            },
            waitForTerminal: async () => ({ timedOut: true }),
            verifyGoalBinding: async () => ({ ok: true }),
            killGoal: async () => ({ ok: true }),
            confirmCleanup: async () => true,
          },
        });
        expect(recRes.exitCode).toBe(2);
        expect(recRes.errors.join("\n")).toMatch(/lock|busy|slot 1/i);
      } finally {
        heldLock.release?.();
      }
    }

    // Subcase B: Corrupt/unreadable .intent.json in an unsettled slot (no result.json) -> retain raw file, return exitCode 11!
    {
      const fx = setupOneItemPack("r13-03-corrupt-intent");
      const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
      mkdirSync(slotDir, { recursive: true });
      const rawCorrupt = "{ truncated corrupt intent\n";
      writeFileSync(join(slotDir, ".intent.json"), rawCorrupt);

      const recRes = await recoverPersistedSlotsOnly({
        trapDir: fx.trapDir,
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
          verifyGoalBinding: async () => ({ ok: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
      expect(recRes.exitCode).toBe(11);
      expect(recRes.errors.join("\n")).toMatch(/corrupt|unsettled|intent/i);
      expect(readFileSync(join(slotDir, ".intent.json"), "utf8")).toBe(rawCorrupt);
    }

    // Subcase C: Overdue lost-response `[over-limit-unknown]` (`submitted_at !== null`, `goal_id: null`, `now >= deadline_at`)
    // when manifest is ALSO broken -> MUST preserve .intent.json, publish retired result.json (`status: "error"`,
    // `goal_id: null`, `cleanup_confirmed: false`), emit 0 POSTs & 0 kills, and exit 11 (H-18 S13 hold)!
    {
      const fx = setupOneItemPack("r13-03-overlimit-unknown");
      const { slotDir } = seedIntent(fx.trapDir, 1, fx.sha, null, startedMs, {
        submittedAt: new Date(startedMs + 1000).toISOString(),
      });
      const rawIntentBefore = readFileSync(join(slotDir, ".intent.json"), "utf8");
      // Break manifest so CLI cannot proceed to normal runs!
      writeFileSync(join(fx.trapDir, "inbox", "t1.md"), "tampered hash mismatch\n");

      let submits = 0;
      let kills = 0;
      const cliRes = await runTrapCli(["run", "trap-1", "--trap-dir", fx.trapDir, "--k", "1"], {}, {
        nowMs: () => startedMs + 950_000,
        port: {
          prepareRequest: async () => {
            throw new Error("must not prepare");
          },
          submitRequestBody: async () => {
            submits += 1;
            return { goal_id: ID.goal, replayed: true };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async () => ({ ok: true }),
          killGoal: async () => {
            kills += 1;
            return { ok: true };
          },
          confirmCleanup: async () => true,
        },
      });
      expect(submits).toBe(0);
      expect(kills).toBe(0);
      expect(cliRes.exitCode).toBe(11);
      expect(cliRes.stderr).toMatch(/submission outcome unknown|over-limit|retired/i);
      expect(readFileSync(join(slotDir, ".intent.json"), "utf8")).toBe(rawIntentBefore);
      const retired = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as TrapRunRecord;
      expect(retired.status).toBe("error");
      expect(retired.goal_id).toBeNull();
      expect(retired.cleanup_confirmed).toBe(false);
      expect(retired.fail_reason).toBe("submission outcome unknown after deadline; slot retired");
    }
  });
});
