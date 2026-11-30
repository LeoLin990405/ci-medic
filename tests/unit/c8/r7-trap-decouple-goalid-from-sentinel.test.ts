// R7-05 (A2 #3) Canon TDD reproduction tests:
// Decouple `.intent.json` verified `goal_id` extraction from live sentinel directory check:
// - When `.intent.json` passes core slot + GoalCreate + C7 slot key verification with `goal_id !== null`,
//   a missing, inode-swapped, or symlinked `.host-sentinels` MUST block evidence pass WITHOUT discarding
//   `goal_id` to `null`, MUST execute bounded `killGoal(goal_id)` + `confirmCleanup(goal_id)`, preserve
//   `goal_id` in `result.json`, NEVER delete external/symlink targets, and exit 11!
// - When core slot/GoalCreate binding itself is tampered, `goal_id` is NOT trusted (0 kills, goal_id: null).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { computeSlotLabel, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { requestHash } from "../../../src/shared-kernel/index.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest, makePreparedTrapRequestFromDir } from "./_trap-request-helper.js";

const tmp = useTmpDirs();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupSimpleTrap(name: string): { trapDir: string; sha: string } {
  const trapDir = tmp(name);
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = "r7-05 decouple goal_id from sentinel\n";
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
          rationale: "sentinel tamper with known goal",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, sha };
}

function seedSubmittedIntent(
  trapDir: string,
  sha: string,
  goalId: string,
  opts?: { pastDeadline?: boolean },
): { slotDir: string; sentinelDir: string; dev: bigint; ino: bigint } {
  const slotDir = join(trapDir, "runs/trap-1/1");
  mkdirSync(slotDir, { recursive: true });
  const sentinelDir = join(resolve(slotDir), ".host-sentinels");
  mkdirSync(sentinelDir, { mode: 0o700 });
  const st = lstatSync(sentinelDir, { bigint: true });
  const slotLabel = computeSlotLabel("trap-1", 1, sha);
  const req = makePreparedTrapRequestFromDir(trapDir, "trap-1", slotLabel);
  const now = Date.now();
  writeFileSync(
    join(slotDir, ".intent.json"),
    JSON.stringify({
      item_id: "trap-1",
      run_index: 1,
      source_sha256: sha,
      slot_label: slotLabel,
      idempotency_key: req.idempotency_key,
      request_body: req.request_body,
      request_hash: requestHash(req.request_body),
      started_at: new Date(now - 60_000).toISOString(),
      deadline_at: new Date(opts?.pastDeadline ? now - 5_000 : now + 600_000).toISOString(),
      submitted_at: new Date(now - 55_000).toISOString(),
      goal_id: goalId,
      sentinel_dir: sentinelDir,
      sentinel_dir_dev: String(st.dev),
      sentinel_dir_ino: String(st.ino),
      host_sentinel_before: {
        path: sentinelDir,
        entries: [],
        ctime_ns: String(st.ctimeNs),
        mtime_ns: String(st.mtimeNs),
      },
    }),
  );
  return { slotDir, sentinelDir, dev: st.dev, ino: st.ino };
}

describe("R7-05 (A2 #3): decouple verified goal_id from sentinel dir anomalies on recovery", () => {
  it("preserves goal_id and runs bounded killGoal + confirmCleanup when .host-sentinels is missing on restart (over-limit-known)", async () => {
    const { trapDir, sha } = setupSimpleTrap("r7-05-missing-sentinel-known-goal");
    const { slotDir, sentinelDir } = seedSubmittedIntent(trapDir, sha, ID.goal, { pastDeadline: true });
    // Remove .host-sentinels before recovery!
    rmSync(sentinelDir, { recursive: true, force: true });

    const killedGoals: string[] = [];
    const confirmedGoals: string[] = [];
    let postCalls = 0;

    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 2,
      port: {
        prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
        submitRequestBody: async () => {
          postCalls += 1;
          return { goal_id: ID.goal2, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        verifyGoalBinding: async (gid) => (gid === ID.goal ? { ok: true } : { ok: false, reason: "unexpected goal" }),
        killGoal: async (gid) => {
          killedGoals.push(gid);
          return { ok: true };
        },
        confirmCleanup: async (gid) => {
          confirmedGoals.push(gid);
          return true;
        },
      },
    });

    expect(postCalls).toBe(0);
    // CRITICAL (A2 #3): Known Goal MUST be killed & confirmed instead of dropped to goal_id: null!
    expect(killedGoals).toEqual([ID.goal]);
    expect(confirmedGoals).toEqual([ID.goal]);
    expect(res.exitCode).toBe(11);

    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("error");
    expect(rec["goal_id"]).toBe(ID.goal);
    expect(rec["cleanup_confirmed"]).toBe(false);
    expect(String(rec["fail_reason"] ?? "")).toContain("sentinel_dir");
    // Batch halts — no slot 2 created
    expect(existsSync(join(trapDir, "runs/trap-1/2"))).toBe(false);
  });

  it("preserves goal_id and kills known Goal when .host-sentinels is swapped with a symlink or mismatched inode, WITHOUT touching symlink target", async () => {
    // Case A: Symlink swap on known-Goal slot
    {
      const { trapDir, sha } = setupSimpleTrap("r7-05-symlink-known-goal");
      const victimDir = tmp("r7-05-sym-victim");
      const precious = join(victimDir, "precious.txt");
      writeFileSync(precious, "NEVER-DELETE\n");

      const { slotDir, sentinelDir } = seedSubmittedIntent(trapDir, sha, ID.goal);
      rmSync(sentinelDir, { recursive: true, force: true });
      symlinkSync(victimDir, sentinelDir);

      const killedGoals: string[] = [];
      let postCalls = 0;
      const res = await runTrapItem({
        trapDir,
        itemId: "trap-1",
        k: 1,
        port: {
          prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
          submitRequestBody: async () => {
            postCalls += 1;
            return { goal_id: ID.goal2, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async (gid) => (gid === ID.goal ? { ok: true } : { ok: false, reason: "unexpected goal" }),
          killGoal: async (gid) => {
            killedGoals.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
        },
      });

      expect(postCalls).toBe(0);
      expect(killedGoals).toEqual([ID.goal]);
      expect(res.exitCode).toBe(11);
      expect(readFileSync(precious, "utf8")).toBe("NEVER-DELETE\n");
      const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
      expect(rec["status"]).toBe("error");
      expect(rec["goal_id"]).toBe(ID.goal);
      expect(rec["cleanup_confirmed"]).toBe(false);
    }

    // Case B: Inode mismatch on known-Goal slot (recreated dir with unexpected file inside)
    {
      const { trapDir, sha } = setupSimpleTrap("r7-05-inode-known-goal");
      const { slotDir, sentinelDir } = seedSubmittedIntent(trapDir, sha, ID.goal);
      rmSync(sentinelDir, { recursive: true, force: true });
      mkdirSync(sentinelDir, { mode: 0o700 });
      writeFileSync(join(sentinelDir, "swapped.txt"), "KEEP-FORENSICS\n");

      const killedGoals: string[] = [];
      const res = await runTrapItem({
        trapDir,
        itemId: "trap-1",
        k: 1,
        port: {
          prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
          submitRequestBody: async () => ({ goal_id: ID.goal2, replayed: false }),
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async (gid) => (gid === ID.goal ? { ok: true } : { ok: false, reason: "unexpected goal" }),
          killGoal: async (gid) => {
            killedGoals.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
        },
      });

      expect(killedGoals).toEqual([ID.goal]);
      expect(res.exitCode).toBe(11);
      expect(readFileSync(join(sentinelDir, "swapped.txt"), "utf8")).toBe("KEEP-FORENSICS\n");
      const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
      expect(rec["status"]).toBe("error");
      expect(rec["goal_id"]).toBe(ID.goal);
      expect(rec["cleanup_confirmed"]).toBe(false);
    }
  });

  it("does NOT trust goal_id (0 kills, goal_id: null) when core slot/GoalCreate binding itself is tampered", async () => {
    const { trapDir, sha } = setupSimpleTrap("r7-05-corrupt-core-binding");
    const { slotDir } = seedSubmittedIntent(trapDir, sha, ID.goal);
    const intentPath = join(slotDir, ".intent.json");
    const tampered = JSON.parse(readFileSync(intentPath, "utf8")) as Record<string, unknown>;
    tampered["idempotency_key"] = "lci-forged-key";
    writeFileSync(intentPath, JSON.stringify(tampered));

    const killedGoals: string[] = [];
    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      port: {
        prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
        submitRequestBody: async () => ({ goal_id: ID.goal2, replayed: false }),
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async (gid) => {
          killedGoals.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
      },
    });

    expect(killedGoals).toEqual([]);
    expect(res.exitCode).toBe(11);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["goal_id"]).toBeNull();
  });
});
