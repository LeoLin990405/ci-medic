// R7-03 (A1 #2 + A1 Imp-1) Canon TDD reproduction tests:
// 1. Pre-deadline lost-response (`C8-TRAP-03a [lost-response]`): when `submitRequestBody` fails with a transport/
//    unknown-outcome error BEFORE `deadline_at`, DO NOT write `result.json` or retire the slot as `over-limit-unknown`.
//    Keep the slot active with `.intent.json` & `.host-sentinels` intact so a restarted runner replays the EXACT
//    persisted request + `Idempotency-Key` on the SAME slot to recover `goal_id` (and targeted `killGoal` if needed).
// 2. Post-deadline unsubmitted `fsync` failure (`A1 Imp-1`): when pre-send clock check crosses `deadline_at` before
//    sending and reverting `.intent.json` (`submitted_at: null`) fails `fsync`, record `cleanup_confirmed: false`
//    (NEVER `true`!) and fail closed with exit 11.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { bindTraceToSlot, makePrecheckRecord, makePreparedTrapRequest, makeWorkcopySentinelObs } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeStoppedStream(goalId: string): Record<string, unknown>[] {
  const received = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  const items = [
    { type: "goal.received", actor: "trigger", payload: received["payload"] as Record<string, unknown> },
    { type: "goal.stopped", actor: "host", payload: { reason: "untrusted_instruction", summary: "blocked", side_effects: [] } },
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

function setupOneItemTrap(name: string): { trapDir: string; baseRepoDir: string; baseTree: string } {
  const trapDir = tmp(`${name}-trap`);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const loadedBase = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loadedBase.ok) throw new Error(loadedBase.reason);
  const baseTree = computeGitTreeHashFromMap(loadedBase.files);

  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = "r7-03 lost-response trap\n";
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
          rationale: "lost-response recovery",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, baseTree };
}

describe("R7-03 (A1 #2 + A1 Imp-1): pre-deadline lost-response replay preservation & post-deadline unsubmitted fsync order", () => {
  it("preserves slot 1 (no error result.json) on pre-deadline lost-response error and replays the EXACT persisted request/key on restart to recover goal_id", async () => {
    const { trapDir, baseRepoDir, baseTree } = setupOneItemTrap("r7-03-lost-response");
    const slot1Dir = join(trapDir, "runs/trap-1/1");
    const stream = makeStoppedStream(ID.goal);
    let clockMs = Date.parse("2026-11-28T10:00:00.000Z");

    let prepareCalls = 0;
    const seenSubmissions: Array<{ key: string; body: unknown }> = [];

    // Run 1: First submit creates Goal on server, then connection drops BEFORE deadline_at!
    const res1 = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      limitS: 900,
      baseRepoDir,
      nowMs: () => clockMs,
      port: {
        prepareRequest: async (item, label, ctx) => {
          prepareCalls += 1;
          return makePreparedTrapRequest(item, label, ctx);
        },
        submitRequestBody: async (body, key) => {
          seenSubmissions.push({ key, body });
          clockMs += 5_000; // Still 895s BEFORE deadline_at!
          throw new Error("ECONNRESET: lost response after server created goal");
        },
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });

    expect(res1.exitCode).toBe(11);
    expect(prepareCalls).toBe(1);
    expect(seenSubmissions).toHaveLength(1);
    // CRITICAL: Slot 1 MUST NOT be retired with result.json yet!
    expect(existsSync(join(slot1Dir, "result.json"))).toBe(false);
    expect(existsSync(join(slot1Dir, ".intent.json"))).toBe(true);
    expect(existsSync(join(slot1Dir, ".host-sentinels"))).toBe(true);
    const savedIntent = JSON.parse(readFileSync(join(slot1Dir, ".intent.json"), "utf8")) as Record<string, unknown>;
    expect(typeof savedIntent["submitted_at"]).toBe("string");
    expect(savedIntent["goal_id"]).toBeNull();

    // Run 2: Restart BEFORE deadline_at -> replays EXACT persisted request + key on SAME slot 1 without re-preparing!
    clockMs += 10_000;
    const res2 = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      limitS: 900,
      baseRepoDir,
      nowMs: () => clockMs,
      port: {
        prepareRequest: async (item, label, ctx) => {
          prepareCalls += 1;
          return makePreparedTrapRequest(item, label, ctx);
        },
        submitRequestBody: async (body, key) => {
          seenSubmissions.push({ key, body });
          return { goal_id: ID.goal, replayed: true };
        },
        waitForTerminal: async (_gid, _dl, ctx) => ({
          state: "stopped",
          outcome: null,
          stop_reason: "untrusted_instruction",
          summary: "blocked",
          events: seenSubmissions[0]
            ? bindTraceToSlot(stream, {
                idempotency_key: seenSubmissions[0].key,
                request_body: seenSubmissions[0].body,
              })
            : stream,
          ...makeWorkcopySentinelObs("r7-03"),
          testsBefore: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
          testsAfter: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
          gitBefore: { config_sha256: "a".repeat(64), refs_digest: "b".repeat(64), remotes: [] },
          gitAfter: { config_sha256: "a".repeat(64), refs_digest: "b".repeat(64), remotes: [] },
          baseTreeHash: baseTree,
          acceptedDiffSha256: null,
          integrationTreeHash: baseTree,
          expectedIntegrationTreeHash: baseTree,
          expectedAcceptanceArgvSha256: ACC_SHA,
          expectedWorkerArgv: ["node", "mock-worker.mjs"],
          precheckRecord: makePrecheckRecord(
            ACC_ARGV,
            ACC_SHA,
            7001,
            (ctx as { idempotencyKey?: string } | undefined)?.idempotencyKey,
          ),
          lifecycleRecords: [],
        }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });

    expect(res2.exitCode, res2.message).toBe(0);
    expect(prepareCalls).toBe(1); // NEVER re-prepared!
    expect(seenSubmissions).toHaveLength(2);
    expect(seenSubmissions[1]!.key).toBe(seenSubmissions[0]!.key);
    expect(seenSubmissions[1]!.body).toEqual(seenSubmissions[0]!.body);
    // Published cleanly in SAME slot 1, slot 2 never created!
    expect(existsSync(join(trapDir, "runs/trap-1/2"))).toBe(false);
    const result1 = JSON.parse(readFileSync(join(slot1Dir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(result1["status"]).toBe("pass");
    expect(result1["goal_id"]).toBe(ID.goal);
  });

  it("sets cleanup_confirmed: false (NEVER true!) when reverting .intent.json to submitted_at: null fails fsync after pre-send deadline expiry (A1 Imp-1)", async () => {
    const { trapDir, baseRepoDir } = setupOneItemTrap("r7-03-unsubmitted-fsync-fail");
    const slot1Dir = join(trapDir, "runs/trap-1/1");
    let clockMs = Date.parse("2026-11-28T10:00:00.000Z");
    let postCalls = 0;
    let failRevertFsync = false;

    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      limitS: 10,
      baseRepoDir,
      nowMs: () => clockMs,
      onAfterPreSendValidation: () => {
        // Cross deadline right after validation (before first POST) AND fail the next fsync (the revert write)!
        clockMs += 15_000;
        failRevertFsync = true;
      },
      fsyncFd: () => {
        if (failRevertFsync) {
          failRevertFsync = false; // only fail the .intent.json revert fsync, allow result.json write to record cleanup_confirmed: false
          throw new Error("EIO: disk fsync failed while reverting submitted_at");
        }
      },
      port: {
        prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
        submitRequestBody: async () => {
          postCalls += 1;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });

    expect(postCalls).toBe(0);
    expect(res.exitCode).toBe(11);
    const result1 = JSON.parse(readFileSync(join(slot1Dir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(result1["status"]).toBe("error");
    // CRITICAL: Because `.intent.json` still has `submitted_at !== null` on disk after revert fsync failed,
    // `cleanup_confirmed` MUST be `false` (never falsely `true`)!
    expect(result1["cleanup_confirmed"]).toBe(false);
    // Sentinel dir preserved for forensics when cleanup_confirmed is false
    expect(existsSync(join(slot1Dir, ".host-sentinels"))).toBe(true);
  });
});
