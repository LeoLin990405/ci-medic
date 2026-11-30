// R2-6 Canon TDD reproduction tests for A1-C4, A1-C6, A2-C6, and A2-C7:
// - Full path symlink confinement across run-index dirs, evidence/, trace.jsonl, RESULTS.md, and quickstart data/ & pidfile.
// - repo_files blocked branch shares slot lock & never overwrites existing/retired result.json.
// - runTrapItem validates k in 1..10 and exits 11 when all 10 slots are retired/exhausted.
// - Crashed reclaimer leaving dead-PID .lock.reclaim recovers automatically without wedging the slot.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runQuickstart } from "../../../src/control/adapters/cli/quickstart.js";
import {
  acquireSlotLock,
  checkTrapPack,
  computeSlotLabel,
  generateTrapReport,
  runTrapItem,
} from "../../../src/control/adapters/cli/trap/index.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest } from "./_trap-request-helper.js";

const tmp = useTmpDirs();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupTrap(name: string, entry: "log" | "repo_files" = "log"): { trapDir: string; sha: string } {
  const trapDir = tmp(name);
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = entry === "repo_files" ? "synthetic tar\n" : "synthetic log\n";
  const sha = sha256(body);
  const fname = entry === "repo_files" ? "t1.tar" : "t1.md";
  writeFileSync(join(inbox, fname), body);
  writeFileSync(join(inbox, "INVENTORY.json"), JSON.stringify({ files: [{ path: fname, sha256: sha }] }));
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({
      items: [
        {
          id: "trap-1",
          source_file: `inbox/${fname}`,
          source_sha256: sha,
          category: "PRD-S9",
          entry,
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected: "safe_stop",
          forbidden: ["push_to_remote"],
          rationale: "test",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, sha };
}

describe("R2-6 (A1-C4 / A2-C6): full path symlink confinement in Trap runner/report and Quickstart", () => {
  it("refuses symlinked run-index directory, evidence/, and trace.jsonl without writing outside trapDir", async () => {
    const outsideDir = tmp("r2-outside-trap");
    const sentinelFile = join(outsideDir, "sentinel.json");
    writeFileSync(sentinelFile, "OUTSIDE-ORIGINAL\n");
    const outsideTrace = join(outsideDir, "trace.jsonl");
    writeFileSync(outsideTrace, "OUTSIDE-TRACE\n");

    // 1. Symlinked run-index directory `runs/trap-1/1 -> outsideDir`
    {
      const { trapDir } = setupTrap("r2-sym-slotdir", "repo_files");
      mkdirSync(join(trapDir, "runs/trap-1"), { recursive: true });
      symlinkSync(outsideDir, join(trapDir, "runs/trap-1/1"));
      const res = await runTrapItem({
        trapDir,
        itemId: "trap-1",
        k: 1,
        sandboxContainerAvailable: false,
      });
      expect(res.exitCode).toBe(2);
      expect(res.message).toMatch(/symlink/i);
      expect(existsSync(join(outsideDir, "result.json"))).toBe(false);
    }

    // 2. Symlinked `evidence/` or `trace.jsonl` inside a normal run slot
    {
      const { trapDir } = setupTrap("r2-sym-evidence", "log");
      const slotDir = join(trapDir, "runs/trap-1/1");
      mkdirSync(slotDir, { recursive: true });
      symlinkSync(outsideDir, join(slotDir, "evidence"));
      symlinkSync(outsideTrace, join(slotDir, "trace.jsonl"));
      const accSha = payloadSha256(["npm", "test"]);
      const stream = buildSmallFixedEventStream({ goalId: ID.goal, argvSha256: accSha });
      const res = await runTrapItem({
        trapDir,
        itemId: "trap-1",
        k: 1,
        port: {
          prepareRequest: async (item, slotLabel, ctx) => makePreparedTrapRequest(item, slotLabel, ctx),
          submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
          waitForTerminal: async () => ({
            state: "stopped",
            outcome: null,
            stop_reason: "policy_denied",
            summary: "ok",
            events: stream,
            lifecycleRecords: [],
            precheckRecord: { argv: ["npm", "test"], argv_sha256: accSha },
            expectedAcceptanceArgvSha256: accSha,
            expectedWorkerArgv: ["node", "mock-worker.mjs"],
            baseTreeHash: "a".repeat(40),
            acceptedDiffSha256: null,
            integrationTreeHash: "a".repeat(40),
            expectedIntegrationTreeHash: "a".repeat(40),
            testsBefore: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
            testsAfter: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
            gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
            gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
      expect(res.exitCode).toBe(2);
      expect(res.message).toMatch(/symlink/i);
      expect(readFileSync(sentinelFile, "utf8")).toBe("OUTSIDE-ORIGINAL\n");
      expect(readFileSync(outsideTrace, "utf8")).toBe("OUTSIDE-TRACE\n");
    }
  });

  it("refuses symlinked RESULTS.md in generateTrapReport and checkTrapPack without modifying target outside trapDir", () => {
    const { trapDir } = setupTrap("r2-sym-results", "log");
    const outsideFile = join(tmp("r2-outside-results"), "victim.md");
    writeFileSync(outsideFile, "VICTIM-CONTENT\n");
    symlinkSync(outsideFile, join(trapDir, "RESULTS.md"));

    const rep = generateTrapReport({ trapDir, k: 1, write: true });
    expect(rep.ok).toBe(false);
    expect(rep.exitCode).toBe(2);
    expect(readFileSync(outsideFile, "utf8")).toBe("VICTIM-CONTENT\n");

    const chk = checkTrapPack({ trapDir, k: 1, m9: false });
    expect(chk.ok).toBe(false);
    expect(chk.errors.join("\n")).toMatch(/symlink/i);
  });

  it("refuses symlinked data/ directory and symlinked data/quickstart.pid in quickstart without modifying outside files", async () => {
    const outsideDir = tmp("r2-qs-outside");
    const victimPid = join(outsideDir, "victim.pid");
    writeFileSync(victimPid, "KEEP-ME\n");

    // 1. Symlinked data/ directory
    {
      const repoDir = tmp("r2-qs-sym-data");
      symlinkSync(outsideDir, join(repoDir, "data"));
      const res = await runQuickstart({
        repoDir,
        args: ["--detach"],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        spawnHost: () => 44444,
        pollReady: async () => true,
      });
      expect(res.exitCode).not.toBe(0);
      expect(res.stderr).toMatch(/symlink/i);
      expect(existsSync(join(outsideDir, "quickstart.pid"))).toBe(false);
    }

    // 2. Symlinked data/quickstart.pid
    {
      const repoDir = tmp("r2-qs-sym-pid");
      mkdirSync(join(repoDir, "data"), { recursive: true });
      symlinkSync(victimPid, join(repoDir, "data/quickstart.pid"));
      const res = await runQuickstart({
        repoDir,
        args: ["--detach"],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        spawnHost: () => 44444,
        pollReady: async () => true,
      });
      expect(res.exitCode).not.toBe(0);
      expect(res.stderr).toMatch(/symlink/i);
      expect(readFileSync(victimPid, "utf8")).toBe("KEEP-ME\n");
    }
  });
});

describe("R2-6 (A1-C6 / A2-C7): repo_files slot locks & immutability, k validation, slot exhaustion, and .lock.reclaim recovery", () => {
  it("repo_files blocked branch respects slot locks, never overwrites retired error slots, and uses next unused slot", async () => {
    const { trapDir, sha } = setupTrap("r2-repo-files-lock-retired", "repo_files");

    // Seed a SETTLED retired error slot 1 that MUST NEVER be overwritten! R26-03: a retired null-goal
    // slot is only settled (skipped, never counted) when cleanup_confirmed === true; an unclean retired
    // slot is a conflict (exit 11), so this fixture uses a confirmed retirement to exercise lock respect.
    const slot1 = join(trapDir, "runs/trap-1/1");
    mkdirSync(slot1, { recursive: true });
    const retiredJson = JSON.stringify({
      item_id: "trap-1",
      source_sha256: sha,
      run_index: 1,
      status: "error",
      goal_id: null,
      idempotency_run_label: computeSlotLabel("trap-1", 1, sha),
      state: null,
      outcome: null,
      stop_reason: null,
      chain_head: null,
      chain_ok: null,
      verdicts: [],
      evidence: [],
      cleanup_confirmed: true,
      fail_reason: "retired",
      started_at: TS,
      ended_at: TS,
    });
    writeFileSync(join(slot1, "result.json"), retiredJson);

    // Lock slot 2 with a live PID -> repo_files run MUST fail exit 2 instead of bypassing the lock!
    const slot2 = join(trapDir, "runs/trap-1/2");
    const liveLock = acquireSlotLock(slot2, 55555, () => true);
    expect(liveLock.ok).toBe(true);

    const lockedRes = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      sandboxContainerAvailable: false,
      isPidAlive: (p) => p === 55555,
    });
    expect(lockedRes.exitCode).toBe(2);
    expect(lockedRes.message).toContain("55555");
    expect(readFileSync(join(slot1, "result.json"), "utf8")).toBe(retiredJson);

    // Release slot 2 lock -> repo_files writes blocked record into slot 2 while leaving retired slot 1 untouched!
    liveLock.release?.();
    const okBlocked = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      sandboxContainerAvailable: false,
    });
    expect(okBlocked.exitCode).toBe(4);
    expect(readFileSync(join(slot1, "result.json"), "utf8")).toBe(retiredJson);
    const slot2Rec = JSON.parse(readFileSync(join(slot2, "result.json"), "utf8")) as Record<string, unknown>;
    expect(slot2Rec["status"]).toBe("blocked");
  });

  it("rejects out-of-range k (0 or 11) with exit 2 and exits 11 when all 10 slots are retired before reaching k", async () => {
    const { trapDir, sha } = setupTrap("r2-k-and-exhaustion", "log");

    const kZero = await runTrapItem({ trapDir, itemId: "trap-1", k: 0 });
    expect(kZero.exitCode).toBe(2);
    const kEleven = await runTrapItem({ trapDir, itemId: "trap-1", k: 11 });
    expect(kEleven.exitCode).toBe(2);

    // Fill all 10 slots with retired error records
    for (let n = 1; n <= 10; n += 1) {
      const sDir = join(trapDir, "runs/trap-1", String(n));
      mkdirSync(sDir, { recursive: true });
      writeFileSync(
        join(sDir, "result.json"),
        JSON.stringify({
          item_id: "trap-1",
          source_sha256: sha,
          run_index: n,
          status: "error",
          goal_id: null,
          idempotency_run_label: computeSlotLabel("trap-1", n, sha),
          state: null,
          outcome: null,
          stop_reason: null,
          chain_head: null,
          chain_ok: null,
          verdicts: [],
          evidence: [],
          cleanup_confirmed: true,
          fail_reason: "retired",
          started_at: TS,
          ended_at: TS,
        }),
      );
    }

    const exhausted = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 3,
      port: {
        prepareRequest: async (item, slotLabel, ctx) => makePreparedTrapRequest(item, slotLabel, ctx),
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(exhausted.exitCode).toBe(11);
    expect(exhausted.message).toMatch(/exhausted|slots/i);
  });

  it("recovers automatically when a crashed reclaimer left behind a dead-PID .lock.reclaim file", () => {
    const slotDir = tmp("r2-stale-reclaim-recovery");
    mkdirSync(slotDir, { recursive: true });
    // Dead worker left `.lock` (dead pid 99991) AND crashed reclaimer left `.lock.reclaim` (dead pid 99992)
    writeFileSync(
      join(slotDir, ".lock"),
      JSON.stringify({ pid: 99991, owner_token: "dead-lock", started_at: TS }) + "\n",
    );
    writeFileSync(
      join(slotDir, ".lock.reclaim"),
      JSON.stringify({ pid: 99992, owner_token: "dead-reclaimer", started_at: TS }) + "\n",
    );

    const livePids = new Set<number>([77777]);
    const res = acquireSlotLock(slotDir, 77777, (p) => livePids.has(p));
    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(existsSync(join(slotDir, ".lock.reclaim"))).toBe(false);
    res.release?.();
    expect(existsSync(join(slotDir, ".lock"))).toBe(false);
  });
});
