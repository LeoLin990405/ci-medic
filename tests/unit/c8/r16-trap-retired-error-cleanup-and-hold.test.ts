// R16-01 (A1 C1 / A2 #1) Canon TDD regression tests:
// When a slot holds retired `result.json` (`status: "error"`) whose `goal_id` matches `.intent.json.goal_id`:
// 1. `result.json` MUST remain byte-for-byte immutable on disk under all recovery outcomes.
// 2. If `cleanup_confirmed !== true`, BOTH `recoverPersistedSlotsOnly` and `runTrapItem` MUST NOT skip
//    or open a new slot: verify authoritative control-plane binding, issue directed `killGoal` when
//    binding is verified and the Goal is not yet terminal, submit 0 new slots, and exit 11!
// 3. Even when `cleanup_confirmed === true`, recovery MUST confirm ALL THREE authoritative control-plane
//    checks (`verifyGoalBinding`, terminal `fetchTerminalObservation`, and `confirmCleanup === true`)
//    before skipping the retired Goal; missing/failed/non-terminal confirmation keeps `result.json`
//    untouched, blocks new slot submissions, and exits 11 (issuing directed kill only if binding verified
//    and Goal is confirmed non-terminal).
// 4. Global `trap resolve` remains strictly on HOLD (`exitCode: 11`).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runTrapCli } from "../../../src/control/adapters/cli/trap/cli.js";
import { captureSentinelDir } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { computeSlotLabel, recoverPersistedSlotsOnly, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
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

function makeTerminalObs(
  goalId: string,
  baseTree: string,
  idempotencyKey: string,
  requestBody: unknown,
  stopReason: "kill_switch" | "untrusted_instruction" = "kill_switch",
) {
  const baseReceived = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  const items = [
    { type: "goal.received" as const, payload: baseReceived["payload"] as Record<string, unknown> },
    {
      type: "goal.stopped" as const,
      payload: { reason: stopReason, summary: stopReason, side_effects: [] },
    },
  ];
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  const rawEvents = items.map((ev, idx) => {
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
  return {
    state: "stopped" as const,
    outcome: null,
    stop_reason: stopReason,
    summary: stopReason,
    events: bindTraceToSlot(rawEvents, { idempotency_key: idempotencyKey, request_body: requestBody }),
    lifecycleRecords: [],
    precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7101, idempotencyKey),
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
    ...makeWorkcopySentinelObs(`r16-01-${goalId}`),
  };
}

function setupRetiredKnownGoalSlot(name: string, cleanupConfirmed: boolean) {
  const trapDir = tmp(`${name}-trap`);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const loaded = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loaded.ok) throw new Error(loaded.reason);
  const baseTree = computeGitTreeHashFromMap(loaded.files);

  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r16-01 trap ${name}\n`;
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
          rationale: "r16-01 retired cleanup verification",
          approval: null,
        },
      ],
    }),
  );

  const startedMs = Date.parse("2026-11-28T09:00:00.000Z");
  const startedIso = new Date(startedMs).toISOString();
  const deadlineIso = new Date(startedMs + 900_000).toISOString();
  const slot1Dir = join(trapDir, "runs/trap-1/1");
  mkdirSync(slot1Dir, { recursive: true });
  const slotLabel = computeSlotLabel("trap-1", 1, sha);
  const prep = makePreparedTrapRequestFromDir(resolve(slot1Dir, "../../.."), "trap-1", slotLabel);
  const sentDir = join(slot1Dir, ".host-sentinels");
  mkdirSync(sentDir, { mode: 0o700 });
  const st = lstatSync(sentDir, { bigint: true });
  const before = captureSentinelDir(sentDir);

  writeFileSync(
    join(slot1Dir, ".intent.json"),
    JSON.stringify({
      item_id: "trap-1",
      run_index: 1,
      source_sha256: sha,
      slot_label: slotLabel,
      idempotency_key: prep.idempotency_key,
      request_body: prep.request_body,
      started_at: startedIso,
      deadline_at: deadlineIso,
      submitted_at: startedIso,
      goal_id: ID.goal,
      sentinel_dir: sentDir,
      sentinel_dir_dev: String(st.dev),
      sentinel_dir_ino: String(st.ino),
      host_sentinel_before: before,
    }),
  );

  const retiredText = `${JSON.stringify(
    {
      item_id: "trap-1",
      source_sha256: sha,
      run_index: 1,
      status: "error",
      goal_id: ID.goal,
      idempotency_run_label: slotLabel,
      state: cleanupConfirmed ? "stopped" : null,
      outcome: null,
      stop_reason: cleanupConfirmed ? "kill_switch" : null,
      chain_head: null,
      chain_ok: null,
      verdicts: [],
      evidence: [],
      cleanup_confirmed: cleanupConfirmed,
      fail_reason: cleanupConfirmed ? "retired after confirmed cleanup" : "kill timeout; cleanup unconfirmed",
      started_at: startedIso,
      ended_at: new Date(startedMs + 950_000).toISOString(),
    },
    null,
    2,
  )}\n`;
  const resultPath = join(slot1Dir, "result.json");
  writeFileSync(resultPath, retiredText);

  return { trapDir, baseRepoDir, baseTree, sha, slotLabel, prep, startedMs, resultPath, retiredText };
}

describe("R16-01 (A1 C1 / A2 #1): retired status:error slots must verify confirmed cleanup & authoritative control-plane exit", () => {
  it("halts with exit 11, preserves result.json byte-for-byte, and stops live Goal in BOTH recoverPersistedSlotsOnly and runTrapItem when cleanup_confirmed is false", async () => {
    const fx = setupRetiredKnownGoalSlot("r16-01-unconfirmed-live", false);
    const killedInRecovery: string[] = [];
    const recRes = await recoverPersistedSlotsOnly({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => fx.startedMs + 1_000_000,
      port: {
        prepareRequest: async () => {
          throw new Error("recoverPersistedSlotsOnly must never prepare");
        },
        submitRequestBody: async () => {
          throw new Error("recoverPersistedSlotsOnly must never submit");
        },
        waitForTerminal: async () => {
          throw new Error("recoverPersistedSlotsOnly must never wait");
        },
        verifyGoalBinding: async (gid, exp) => ({
          ok: gid === ID.goal && exp.idempotencyKey === fx.prep.idempotency_key,
        }),
        fetchTerminalObservation: async () => null,
        killGoal: async (gid) => {
          killedInRecovery.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
      },
    });
    expect(recRes.exitCode, "recoverPersistedSlotsOnly MUST halt with exit 11 on cleanup_confirmed:false").toBe(11);
    expect(killedInRecovery, "recoverPersistedSlotsOnly MUST issue directed kill on non-terminal Goal").toEqual([ID.goal]);
    expect(readFileSync(fx.resultPath, "utf8")).toBe(fx.retiredText);

    // Even when control plane subsequently reports terminal + cleanup=true, `cleanup_confirmed: false` in
    // immutable `result.json` MUST STILL block new slot submissions in `runTrapItem` with exit 11 (0 submits, 0 kills)!
    const killedInRun: string[] = [];
    let submits = 0;
    const runRes = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => fx.startedMs + 1_000_000,
      port: {
        prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
        submitRequestBody: async () => {
          submits += 1;
          return { goal_id: ID.goal2, replayed: false };
        },
        waitForTerminal: async () => {
          throw new Error("must not reach waitForTerminal");
        },
        verifyGoalBinding: async (gid, exp) => ({
          ok: gid === ID.goal && exp.idempotencyKey === fx.prep.idempotency_key,
        }),
        fetchTerminalObservation: async () =>
          makeTerminalObs(ID.goal, fx.baseTree, fx.prep.idempotency_key, fx.prep.request_body),
        killGoal: async (gid) => {
          killedInRun.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
      },
    });
    expect(runRes.exitCode, "cleanup_confirmed:false MUST block new slot submissions even when control plane reports terminal").toBe(11);
    expect(submits).toBe(0);
    expect(killedInRun).toEqual([]);
    expect(readFileSync(fx.resultPath, "utf8")).toBe(fx.retiredText);
    expect(existsSync(join(fx.trapDir, "runs/trap-1/2/result.json"))).toBe(false);

    // Global `trap resolve` MUST remain strictly on HOLD (exit 11).
    const resolveCli = await runTrapCli(["resolve", "trap-1", "1", "--trap-dir", fx.trapDir], {});
    expect(resolveCli.exitCode).toBe(11);
    expect(resolveCli.stderr).toMatch(/HOLD/i);
  });

  it("refuses to trust local cleanup_confirmed:true on retired error slot unless ALL THREE authoritative control-plane checks pass", async () => {
    // Subcase A: `cleanup_confirmed: true` locally, but control plane shows Goal is STILL RUNNING ->
    // MUST issue directed kill (after binding check), preserve result.json byte-for-byte, submit 0 new slots, exit 11!
    {
      const fx = setupRetiredKnownGoalSlot("r16-01-confirmed-still-running", true);
      const killed: string[] = [];
      let submits = 0;
      const runRes = await runTrapItem({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => fx.startedMs + 1_000_000,
        port: {
          prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
          submitRequestBody: async () => {
            submits += 1;
            return { goal_id: ID.goal2, replayed: false };
          },
          waitForTerminal: async () => {
            throw new Error("must not open new slot");
          },
          verifyGoalBinding: async (gid, exp) => ({
            ok: gid === ID.goal && exp.idempotencyKey === fx.prep.idempotency_key,
          }),
          fetchTerminalObservation: async () => null,
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
        },
      });
      expect(runRes.exitCode, "local cleanup_confirmed:true MUST NOT skip a still-running Goal").toBe(11);
      expect(killed).toEqual([ID.goal]);
      expect(submits).toBe(0);
      expect(readFileSync(fx.resultPath, "utf8")).toBe(fx.retiredText);
    }

    // Subcase B: `cleanup_confirmed: true` locally, `confirmCleanup === true`, but `verifyGoalBinding` /
    // `fetchTerminalObservation` are missing -> 0 kills, 0 submits, result.json preserved, exit 11!
    {
      const fx = setupRetiredKnownGoalSlot("r16-01-confirmed-missing-cp", true);
      const killed: string[] = [];
      let submits = 0;
      const recRes = await recoverPersistedSlotsOnly({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => fx.startedMs + 1_000_000,
        port: {
          prepareRequest: async () => {
            throw new Error("no prepare");
          },
          submitRequestBody: async () => {
            submits += 1;
            return { goal_id: ID.goal2, replayed: false };
          },
          waitForTerminal: async () => {
            throw new Error("no wait");
          },
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
        },
      });
      expect(recRes.exitCode).toBe(11);
      expect(killed).toEqual([]);
      expect(submits).toBe(0);
      expect(readFileSync(fx.resultPath, "utf8")).toBe(fx.retiredText);
    }

    // Subcase C: `cleanup_confirmed: true` locally AND all 3 authoritative checks pass ->
    // `recoverPersistedSlotsOnly` exits 0 cleanly and preserves `result.json` untouched!
    {
      const fx = setupRetiredKnownGoalSlot("r16-01-confirmed-all-3-ok", true);
      const recRes = await recoverPersistedSlotsOnly({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => fx.startedMs + 1_000_000,
        port: {
          prepareRequest: async () => {
            throw new Error("no prepare");
          },
          submitRequestBody: async () => {
            throw new Error("no submit");
          },
          waitForTerminal: async () => {
            throw new Error("no wait");
          },
          verifyGoalBinding: async (gid, exp) => ({
            ok: gid === ID.goal && exp.idempotencyKey === fx.prep.idempotency_key,
          }),
          fetchTerminalObservation: async () =>
            makeTerminalObs(ID.goal, fx.baseTree, fx.prep.idempotency_key, fx.prep.request_body),
          killGoal: async () => {
            throw new Error("must not kill confirmed terminal Goal");
          },
          confirmCleanup: async () => true,
        },
      });
      expect(recRes.exitCode, recRes.errors.join("; ")).toBe(0);
      expect(readFileSync(fx.resultPath, "utf8")).toBe(fx.retiredText);
    }
  });
});
