// R8-03 Canon TDD tests (A1 Imp #2, A2 #2: C7-KILL-03, C7-KILL-03b [resume]):
// Full dataDir ancestor symlink + ownership/world-writable validation in cli-state.ts BEFORE
// scanning, reading, writing, or deleting under dataDir/cli, pending-kill, or last-goal:
// 1. Symlink on dataDir itself: kill --resume, kill <goalId>, kill --all, savePendingKill,
//    deletePendingKill, saveLastGoal, readLastGoal fail closed with 0 HTTP requests, 0 writes, 0 deletions.
// 2. Symlink on an ancestor parent of dataDir (<tmp>/link-parent/nested/data): all operations fail
//    closed with 0 HTTP requests, 0 writes, 0 deletions in the symlink target.
// 3. World-writable dataDir / cli / pending-kill / record file fails closed with 0 HTTP requests,
//    0 writes, and 0 deletions.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  deletePendingKill,
  inspectPendingKills,
  readLastGoal,
  saveLastGoal,
  savePendingKill,
} from "../../../src/control/adapters/cli/cli-state.js";
import { EXIT_CODES } from "../../../src/control/adapters/cli/exit-codes.js";
import { runCli } from "../../../src/control/adapters/cli/cli-runner.js";
import type { ApiClient } from "../../../src/control/ports/api-client.js";

function makeCountingApiClient(counter: { calls: number }): ApiClient {
  const fail = async () => {
    counter.calls += 1;
    throw new Error("HTTP call MUST NOT be made when state directory is untrusted");
  };
  return {
    healthz: fail,
    readyz: fail,
    submitGoal: fail,
    getGoal: fail,
    getGoalEvents: fail,
    streamGoalEvents: fail,
    killGoal: async () => {
      counter.calls += 1;
      return { accepted: true, request_id: "r_r803_1", kill_id: "kill-0123456789abcdef0123456789abcdef" };
    },
    killAll: async () => {
      counter.calls += 1;
      return { accepted: true, request_id: "r_r803_2", kill_id: "kill-0123456789abcdef0123456789abcdef", goal_ids: ["g_01JD0000000000000000000001"] };
    },
    getTrace: fail,
  };
}

function seedTargetStateDir(dir: string, key: string): {
  readonly pendingFile: string;
  readonly lastGoalFile: string;
} {
  const pDir = join(dir, "cli", "pending-kill");
  mkdirSync(pDir, { recursive: true, mode: 0o700 });
  const pendingFile = join(pDir, `${key}.json`);
  writeFileSync(
    pendingFile,
    JSON.stringify({
      idempotency_key: key,
      scope: "global",
      actor_role: "admin",
    }),
    { mode: 0o600 },
  );
  const lastGoalFile = join(dir, "cli", "last-goal");
  writeFileSync(lastGoalFile, "g_01JD0000000000000000000099\n", { mode: 0o600 });
  return { pendingFile, lastGoalFile };
}

describe("R8-03 CLI state full dataDir ancestor symlink and ownership/mode validation", () => {
  it("A1 Imp #2 / A2 #2: symlink on dataDir itself blocks kill --resume, kill, kill --all, and state helpers with 0 HTTP requests, 0 writes, and 0 deletions", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r8-03-self-"));
    try {
      const outsideTarget = join(tmp, "outside-target");
      const seededKey = "cli-kill-all-01JD0000000000000000000001";
      const { pendingFile, lastGoalFile } = seedTargetStateDir(outsideTarget, seededKey);
      const beforeFiles = readdirSync(join(outsideTarget, "cli", "pending-kill")).sort();

      const symlinkDataDir = join(tmp, "data-link");
      symlinkSync(outsideTarget, symlinkDataDir);

      const apiCounter = { calls: 0 };
      const apiClient = makeCountingApiClient(apiCounter);
      const env = {
        CIMEDIC_DATA_DIR: symlinkDataDir,
        CIMEDIC_TOKEN_ADMIN: "admin-secret-token",
        CIMEDIC_TOKEN_OPERATOR: "op-secret-token",
      };

      // 1. kill --resume MUST reject symlinked dataDir with 0 HTTP calls and 0 deletions
      let errResume = "";
      const codeResume = await runCli(["kill", "--resume"], {
        env,
        cwd: tmp,
        apiClient,
        io: { stdout: () => undefined, stderr: (s) => (errResume += s) },
      });
      expect(codeResume, `stderr=${errResume}`).toBe(EXIT_CODES.UNEXPECTED);
      expect(apiCounter.calls, "kill --resume MUST make 0 HTTP requests on symlinked dataDir").toBe(0);
      expect(existsSync(pendingFile), "seeded pending-kill file in target MUST NOT be deleted").toBe(true);

      // 2. kill <goalId> MUST reject symlinked dataDir with 0 HTTP calls and 0 writes
      let errKill = "";
      const codeKill = await runCli(["kill", "g_01JD0000000000000000000002"], {
        env,
        cwd: tmp,
        apiClient,
        io: { stdout: () => undefined, stderr: (s) => (errKill += s) },
      });
      expect(codeKill, `stderr=${errKill}`).toBe(EXIT_CODES.UNEXPECTED);
      expect(apiCounter.calls, "kill <goalId> MUST make 0 HTTP requests on symlinked dataDir").toBe(0);

      // 3. kill --all MUST reject symlinked dataDir with 0 HTTP calls and 0 writes
      let errAll = "";
      const codeAll = await runCli(["kill", "--all"], {
        env,
        cwd: tmp,
        apiClient,
        io: { stdout: () => undefined, stderr: (s) => (errAll += s) },
      });
      expect(codeAll, `stderr=${errAll}`).toBe(EXIT_CODES.UNEXPECTED);
      expect(apiCounter.calls, "kill --all MUST make 0 HTTP requests on symlinked dataDir").toBe(0);

      // 4. Direct helper checks: readLastGoal, saveLastGoal, deletePendingKill, inspectPendingKills
      expect(readLastGoal(symlinkDataDir), "readLastGoal MUST NOT read through symlinked dataDir").toBeNull();
      expect(() => saveLastGoal(symlinkDataDir, "g_01JD0000000000000000000003")).toThrow();
      expect(readFileSync(lastGoalFile, "utf8").trim()).toBe("g_01JD0000000000000000000099");

      deletePendingKill(symlinkDataDir, seededKey);
      expect(existsSync(pendingFile), "deletePendingKill MUST NOT unlink through symlinked dataDir").toBe(true);

      const inspected = inspectPendingKills(symlinkDataDir);
      expect(inspected.dirError).toBeDefined();
      expect(inspected.records).toEqual([]);

      // Verify zero new files were written inside outsideTarget/cli/pending-kill
      expect(readdirSync(join(outsideTarget, "cli", "pending-kill")).sort()).toEqual(beforeFiles);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A1 Imp #2 / A2 #2: symlink on an ancestor parent of dataDir blocks kill --resume, kill, kill --all, and deletes with 0 HTTP requests, 0 writes, and 0 deletions", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r8-03-ancestor-"));
    try {
      const realParent = join(tmp, "real-parent");
      const realNestedDataDir = join(realParent, "nested", "data");
      const seededKey = "cli-kill-all-01JD0000000000000000000002";
      const { pendingFile, lastGoalFile } = seedTargetStateDir(realNestedDataDir, seededKey);
      const beforeFiles = readdirSync(join(realNestedDataDir, "cli", "pending-kill")).sort();

      const linkParent = join(tmp, "link-parent");
      symlinkSync(realParent, linkParent);
      const redirectedDataDir = join(linkParent, "nested", "data");

      const apiCounter = { calls: 0 };
      const apiClient = makeCountingApiClient(apiCounter);
      const env = {
        CIMEDIC_DATA_DIR: redirectedDataDir,
        CIMEDIC_TOKEN_ADMIN: "admin-secret-token",
        CIMEDIC_TOKEN_OPERATOR: "op-secret-token",
      };

      const codeResume = await runCli(["kill", "--resume"], {
        env,
        cwd: tmp,
        apiClient,
        io: { stdout: () => undefined, stderr: () => undefined },
      });
      expect(codeResume).toBe(EXIT_CODES.UNEXPECTED);
      expect(apiCounter.calls).toBe(0);

      const codeKill = await runCli(["kill", "g_01JD0000000000000000000004"], {
        env,
        cwd: tmp,
        apiClient,
        io: { stdout: () => undefined, stderr: () => undefined },
      });
      expect(codeKill).toBe(EXIT_CODES.UNEXPECTED);
      expect(apiCounter.calls).toBe(0);

      const codeAll = await runCli(["kill", "--all"], {
        env,
        cwd: tmp,
        apiClient,
        io: { stdout: () => undefined, stderr: () => undefined },
      });
      expect(codeAll).toBe(EXIT_CODES.UNEXPECTED);
      expect(apiCounter.calls).toBe(0);

      expect(readLastGoal(redirectedDataDir)).toBeNull();
      expect(() =>
        savePendingKill(redirectedDataDir, {
          idempotency_key: "cli-kill-01JD0000000000000000000005",
          scope: "goal",
          actor_role: "operator",
          goal_id: "g_01JD0000000000000000000005",
        }),
      ).toThrow();
      deletePendingKill(redirectedDataDir, seededKey);

      expect(existsSync(pendingFile), "pending-kill file in ancestor symlink target MUST NOT be deleted").toBe(true);
      expect(readFileSync(lastGoalFile, "utf8").trim()).toBe("g_01JD0000000000000000000099");
      expect(readdirSync(join(realNestedDataDir, "cli", "pending-kill")).sort()).toEqual(beforeFiles);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A1 Imp #2 / A2 #2: world-writable dataDir or pending-kill directory/file fails closed with 0 HTTP requests, 0 writes, and 0 deletions", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r8-03-mode-"));
    try {
      // Case A: world-writable dataDir (0o777)
      const wwDataDir = join(tmp, "ww-data");
      const keyA = "cli-kill-all-01JD000000000000000000000A";
      const { pendingFile: pendingA } = seedTargetStateDir(wwDataDir, keyA);
      chmodSync(wwDataDir, 0o777);

      const apiCounter = { calls: 0 };
      const apiClient = makeCountingApiClient(apiCounter);
      const envA = {
        CIMEDIC_DATA_DIR: wwDataDir,
        CIMEDIC_TOKEN_ADMIN: "admin-secret-token",
        CIMEDIC_TOKEN_OPERATOR: "op-secret-token",
      };

      const codeResumeA = await runCli(["kill", "--resume"], {
        env: envA,
        cwd: tmp,
        apiClient,
        io: { stdout: () => undefined, stderr: () => undefined },
      });
      expect(codeResumeA).toBe(EXIT_CODES.UNEXPECTED);
      expect(apiCounter.calls).toBe(0);
      expect(existsSync(pendingA)).toBe(true);

      const codeKillA = await runCli(["kill", "g_01JD000000000000000000000A"], {
        env: envA,
        cwd: tmp,
        apiClient,
        io: { stdout: () => undefined, stderr: () => undefined },
      });
      expect(codeKillA).toBe(EXIT_CODES.UNEXPECTED);
      expect(apiCounter.calls).toBe(0);

      // Case B: world-writable pending-kill record file (0o666) inside safe 0o700 dirs
      const safeDataDir = join(tmp, "safe-data");
      const keyB = "cli-kill-all-01JD000000000000000000000B";
      const { pendingFile: pendingB } = seedTargetStateDir(safeDataDir, keyB);
      chmodSync(pendingB, 0o666);

      const inspectedB = inspectPendingKills(safeDataDir);
      expect(inspectedB.records).toEqual([]);
      expect(inspectedB.corruptFiles.length).toBe(1);

      const codeResumeB = await runCli(["kill", "--resume"], {
        env: {
          CIMEDIC_DATA_DIR: safeDataDir,
          CIMEDIC_TOKEN_ADMIN: "admin-secret-token",
          CIMEDIC_TOKEN_OPERATOR: "op-secret-token",
        },
        cwd: tmp,
        apiClient,
        io: { stdout: () => undefined, stderr: () => undefined },
      });
      expect(codeResumeB).toBe(EXIT_CODES.UNEXPECTED);
      expect(apiCounter.calls).toBe(0);
      expect(existsSync(pendingB)).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
