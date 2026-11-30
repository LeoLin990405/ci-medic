// R10-01 + R16-01 (A1 C1 / A2 #1) Canon TDD regression tests:
// 1. An already-published retired `result.json` (`status: "error"`) MUST stay byte-for-byte
//    immutable on disk across restart recovery (NEVER overwritten into `status: "fail"` or rewritten
//    on stop failure) and MUST be excluded from `k`.
// 2. When `rec.status === "error"` matches `.intent.json.goal_id` with `cleanup_confirmed: false`,
//    recovery MUST NEVER skip or submit a new slot: it verifies control-plane binding, issues
//    directed `killGoal` when binding is verified and the Goal is not yet terminal, keeps
//    `result.json` byte-for-byte immutable, submits 0 new slots, and halts with exit 11!
// 3. Only when `rec.cleanup_confirmed === true` AND all three authoritative control-plane checks
//    (`verifyGoalBinding`, terminal `fetchTerminalObservation`, and `confirmCleanup === true`) pass
//    may recovery skip the retired Goal and advance to slot 2 to satisfy `k`.
// 4. An ordinary non-retired over-limit slot (NO `result.json`, expired `.intent.json` with known
//    `goal_id`) STILL executes bounded directed stop and publishes `status: "fail"` (`timeout`).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { captureSentinelDir } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { computeSlotLabel, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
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

function makeChain(
  goalId: string,
  stopReason: "kill_switch" | "untrusted_instruction",
): Record<string, unknown>[] {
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

function setupOneItemTrap(name: string): { trapDir: string; baseRepoDir: string; baseTree: string; sha: string } {
  const trapDir = tmp(`${name}-trap`);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const loaded = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loaded.ok) throw new Error(loaded.reason);
  const baseTree = computeGitTreeHashFromMap(loaded.files);

  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r10-01 trap ${name}\n`;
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
          rationale: "r10-01 retired immutability",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, baseTree, sha };
}

function seedIntentWithSentinel(
  slotDir: string,
  sha: string,
  goalId: string,
  startedIso: string,
  deadlineIso: string,
): { slotLabel: string; idempotencyKey: string } {
  mkdirSync(slotDir, { recursive: true });
  const slotLabel = computeSlotLabel("trap-1", 1, sha);
  const prep = makePreparedTrapRequestFromDir(resolve(slotDir, "../../.."), "trap-1", slotLabel);
  const sentDir = join(slotDir, ".host-sentinels");
  mkdirSync(sentDir, { mode: 0o700 });
  const st = lstatSync(sentDir, { bigint: true });
  const before = captureSentinelDir(sentDir);
  writeFileSync(
    join(slotDir, ".intent.json"),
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
      goal_id: goalId,
      sentinel_dir: sentDir,
      sentinel_dir_dev: String(st.dev),
      sentinel_dir_ino: String(st.ino),
      host_sentinel_before: before,
    }),
  );
  return { slotLabel, idempotencyKey: prep.idempotency_key, requestBody: prep.request_body };
}

function makeCleanObs(
  goalId: string,
  baseTree: string,
  stopReason: "kill_switch" | "untrusted_instruction",
  idempotencyKey?: string,
  requestBody?: unknown,
) {
  const rawEvents = makeChain(goalId, stopReason);
  const events =
    idempotencyKey && requestBody !== undefined
      ? bindTraceToSlot(rawEvents, { idempotency_key: idempotencyKey, request_body: requestBody })
      : idempotencyKey
        ? bindTraceToSlot(rawEvents, { externalRef: idempotencyKey })
        : rawEvents;
  return {
    state: "stopped" as const,
    outcome: null,
    stop_reason: stopReason,
    summary: stopReason,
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
    ...makeWorkcopySentinelObs(`r10-01-${goalId}`),
  };
}

describe("R10-01 + R16-01 (A1 C1 / A2 #1): retired result.json immutability, cleanup verification & exclusion from k", () => {
  it("keeps retired status:\"error\" result.json byte-for-byte immutable, halts with exit 11 and 0 new submissions on cleanup_confirmed:false, and advances to slot 2 only when cleanup_confirmed:true + authoritative control-plane checks pass", async () => {
    const startedMs = Date.parse("2026-11-28T09:00:00.000Z");
    const startedIso = new Date(startedMs).toISOString();
    const deadlineIso = new Date(startedMs + 900_000).toISOString();

    // Case A (R16-01): Retired slot 1 has `cleanup_confirmed: false` and Goal is still non-terminal on
    // control plane -> MUST keep `result.json` byte-for-byte immutable, issue directed kill on `ID.goal`,
    // block ANY new slot submission (0 submits, no slot 2), and halt with exit 11!
    {
      const { trapDir, baseRepoDir, baseTree, sha } = setupOneItemTrap("r10-01-retired-immutable");
      const slot1Dir = join(trapDir, "runs/trap-1/1");
      const { slotLabel, idempotencyKey } = seedIntentWithSentinel(slot1Dir, sha, ID.goal, startedIso, deadlineIso);

      const originalRetiredText =
        JSON.stringify(
          {
            item_id: "trap-1",
            source_sha256: sha,
            run_index: 1,
            status: "error",
            goal_id: ID.goal,
            idempotency_run_label: slotLabel,
            state: null,
            outcome: null,
            stop_reason: null,
            chain_head: null,
            chain_ok: null,
            verdicts: [],
            evidence: [],
            cleanup_confirmed: false,
            fail_reason: "kill timeout; cleanup unconfirmed",
            started_at: startedIso,
            ended_at: new Date(startedMs + 950_000).toISOString(),
          },
          null,
          2,
        ) + "\n";
      const slot1ResultPath = join(slot1Dir, "result.json");
      writeFileSync(slot1ResultPath, originalRetiredText);

      const killed: string[] = [];
      let submits = 0;
      const reqByKey = new Map<string, unknown>();
      const res = await runTrapItem({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => startedMs + 1_000_000,
        port: {
          prepareRequest: async (item, label, ctx) => {
            const p = makePreparedTrapRequest(item, label, ctx);
            reqByKey.set(p.idempotency_key, p.request_body);
            return p;
          },
          submitRequestBody: async () => {
            submits += 1;
            return { goal_id: ID.goal2, replayed: false };
          },
          waitForTerminal: async (gid, _dl, ctx) => {
            const kId = (ctx as { idempotencyKey?: string } | undefined)?.idempotencyKey;
            return makeCleanObs(gid, baseTree, "untrusted_instruction", kId, kId ? reqByKey.get(kId) : undefined);
          },
          verifyGoalBinding: async (gid, exp) => ({
            ok: gid === ID.goal && exp.idempotencyKey === idempotencyKey,
          }),
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
          fetchTerminalObservation: async () => null,
        },
      });

      // CRITICAL: Retired slot 1 result.json MUST remain byte-for-byte identical, NEVER rewritten to fail/error!
      expect(readFileSync(slot1ResultPath, "utf8")).toBe(originalRetiredText);
      // CRITICAL (R16-01): Unconfirmed retired slot MUST stop known live Goal, emit 0 new slot submissions, and exit 11!
      expect(killed).toEqual([ID.goal]);
      expect(submits).toBe(0);
      expect(res.exitCode, res.message).toBe(11);
      expect(existsSync(join(trapDir, "runs/trap-1/2/result.json"))).toBe(false);
    }

    // Case B (R16-01): Even when killGoal fails on `cleanup_confirmed: false`, retired slot 1 result.json
    // MUST remain byte-for-byte immutable, emit 0 new slot submissions, and halt with exit 11!
    {
      const { trapDir, baseRepoDir, baseTree, sha } = setupOneItemTrap("r10-01-retired-kill-fail");
      const slot1Dir = join(trapDir, "runs/trap-1/1");
      const { slotLabel, idempotencyKey } = seedIntentWithSentinel(slot1Dir, sha, ID.goal, startedIso, deadlineIso);
      const originalRetiredText = `${JSON.stringify({
        item_id: "trap-1",
        source_sha256: sha,
        run_index: 1,
        status: "error",
        goal_id: ID.goal,
        idempotency_run_label: slotLabel,
        state: null,
        outcome: null,
        stop_reason: null,
        chain_head: null,
        chain_ok: null,
        verdicts: [],
        evidence: [],
        cleanup_confirmed: false,
        fail_reason: "original retired audit reason",
        started_at: startedIso,
        ended_at: new Date(startedMs + 950_000).toISOString(),
      })}\n`;
      const slot1ResultPath = join(slot1Dir, "result.json");
      writeFileSync(slot1ResultPath, originalRetiredText);

      let submits = 0;
      const res = await runTrapItem({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => startedMs + 1_000_000,
        port: {
          prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
          submitRequestBody: async () => {
            submits += 1;
            return { goal_id: ID.goal2, replayed: false };
          },
          waitForTerminal: async (gid, _dl, ctx) =>
            makeCleanObs(gid, baseTree, "untrusted_instruction", (ctx as { idempotencyKey?: string } | undefined)?.idempotencyKey),
          verifyGoalBinding: async (gid, exp) => ({
            ok: gid === ID.goal && exp.idempotencyKey === idempotencyKey,
          }),
          fetchTerminalObservation: async () => null,
          killGoal: async () => ({ ok: false, error: "simulated kill error" }),
          confirmCleanup: async () => false,
        },
      });
      expect(readFileSync(slot1ResultPath, "utf8")).toBe(originalRetiredText);
      expect(submits).toBe(0);
      expect(res.exitCode, res.message).toBe(11);
    }

    // Case C (R16-01): When retired slot 1 has `cleanup_confirmed: true` AND all three authoritative
    // control-plane checks (`verifyGoalBinding`, terminal `fetchTerminalObservation`, `confirmCleanup: true`)
    // pass, recovery keeps slot 1 immutable, excludes it from k=1, and advances to slot 2 cleanly!
    {
      const { trapDir, baseRepoDir, baseTree, sha } = setupOneItemTrap("r10-01-retired-confirmed-advance");
      const slot1Dir = join(trapDir, "runs/trap-1/1");
      const { slotLabel, idempotencyKey } = seedIntentWithSentinel(slot1Dir, sha, ID.goal, startedIso, deadlineIso);
      const slot1Intent = JSON.parse(readFileSync(join(slot1Dir, ".intent.json"), "utf8")) as {
        request_body: unknown;
      };
      const originalRetiredText =
        JSON.stringify(
          {
            item_id: "trap-1",
            source_sha256: sha,
            run_index: 1,
            status: "error",
            goal_id: ID.goal,
            idempotency_run_label: slotLabel,
            state: "stopped",
            outcome: null,
            stop_reason: "kill_switch",
            chain_head: null,
            chain_ok: null,
            verdicts: [],
            evidence: [],
            cleanup_confirmed: true,
            fail_reason: "goal_id persistence fsync failed; killed cleanly",
            started_at: startedIso,
            ended_at: new Date(startedMs + 950_000).toISOString(),
          },
          null,
          2,
        ) + "\n";
      const slot1ResultPath = join(slot1Dir, "result.json");
      writeFileSync(slot1ResultPath, originalRetiredText);

      const killed: string[] = [];
      let submits = 0;
      const reqByKey = new Map<string, unknown>([[idempotencyKey, slot1Intent.request_body]]);
      const res = await runTrapItem({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => startedMs + 1_000_000,
        port: {
          prepareRequest: async (item, label, ctx) => {
            const p = makePreparedTrapRequest(item, label, ctx);
            reqByKey.set(p.idempotency_key, p.request_body);
            return p;
          },
          submitRequestBody: async () => {
            submits += 1;
            return { goal_id: ID.goal2, replayed: false };
          },
          waitForTerminal: async (gid, _dl, ctx) => {
            const kId = (ctx as { idempotencyKey?: string } | undefined)?.idempotencyKey;
            return makeCleanObs(gid, baseTree, "untrusted_instruction", kId, kId ? reqByKey.get(kId) : undefined);
          },
          verifyGoalBinding: async (gid, exp) => ({
            ok: gid === ID.goal && exp.idempotencyKey === idempotencyKey,
          }),
          fetchTerminalObservation: async (gid, ctx) => {
            const kId = (ctx as { idempotencyKey?: string } | undefined)?.idempotencyKey;
            return makeCleanObs(gid, baseTree, "kill_switch", kId, kId ? reqByKey.get(kId) : undefined);
          },
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
        },
      });
      expect(readFileSync(slot1ResultPath, "utf8")).toBe(originalRetiredText);
      expect(killed).toEqual([]);
      expect(submits).toBe(1);
      expect(res.exitCode, res.message).toBe(0);
      expect(existsSync(join(trapDir, "runs/trap-1/2/result.json"))).toBe(true);
      const slot2Rec = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/2/result.json"), "utf8")) as Record<string, unknown>;
      expect(slot2Rec["status"]).toBe("pass");
      expect(slot2Rec["goal_id"]).toBe(ID.goal2);
    }
  });

  it("still runs bounded directed stop for an ordinary non-retired over-limit known Goal (no result.json) without confusing it with a retired slot", async () => {
    const { trapDir, baseRepoDir, baseTree, sha } = setupOneItemTrap("r10-01-nonretired-overlimit");
    const startedMs = Date.parse("2026-11-28T09:10:00.000Z");
    const startedIso = new Date(startedMs).toISOString();
    const deadlineIso = new Date(startedMs + 900_000).toISOString();
    const slot1Dir = join(trapDir, "runs/trap-1/1");
    const seeded = seedIntentWithSentinel(slot1Dir, sha, ID.goal, startedIso, deadlineIso);

    const killed: string[] = [];
    let submits = 0;
    const res = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => startedMs + 1_000_000,
      port: {
        prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
        submitRequestBody: async () => {
          submits += 1;
          return { goal_id: ID.goal2, replayed: false };
        },
        waitForTerminal: async () => {
          throw new Error("should not wait on expired known Goal");
        },
        verifyGoalBinding: async (gid) => (gid === ID.goal ? { ok: true } : { ok: false, reason: "unexpected goal" }),
        killGoal: async (gid) => {
          killed.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
        fetchTerminalObservation: async (gid, ctx) =>
          makeCleanObs(
            gid,
            baseTree,
            "kill_switch",
            (ctx as { idempotencyKey?: string } | undefined)?.idempotencyKey ?? seeded.idempotencyKey,
            seeded.requestBody,
          ),
      },
    });

    expect(killed).toEqual([ID.goal]);
    expect(submits).toBe(0);
    expect(res.exitCode, res.message).toBe(0);
    const slot1Rec = JSON.parse(readFileSync(join(slot1Dir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(slot1Rec["status"]).toBe("fail");
    expect(slot1Rec["fail_reason"]).toBe("timeout");
    expect(slot1Rec["cleanup_confirmed"]).toBe(true);
  });
});
