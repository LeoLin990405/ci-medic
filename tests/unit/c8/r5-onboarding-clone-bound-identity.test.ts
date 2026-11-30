// R5-04 (A1 C4 / A2 C5) Canon TDD reproduction tests:
// 1. Delete cmdline substring fallback (`src/main.ts` / `dist/main.js`) in terminateVerifiedOrphanPid:
//    an orphan without clone-bound OS start identity (or after quickstart --stop rejects identity mismatch)
//    MUST NOT receive SIGTERM/SIGKILL, MUST preserve cloneDir, and exit non-zero.
// 2. Filter supervisor-hosts.jsonl strictly by canonical `row.cwd === canonicalCloneDir` so another clone's host is never signaled.
// 3. Re-verify OS start identity immediately BEFORE SIGKILL: if PID identity changes between SIGTERM and SIGKILL, skip SIGKILL!
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as onboardingMod from "../../../src/control/adapters/cli/onboarding-check.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

const VALID_README = [
  "## Quickstart",
  "",
  "```bash onboarding",
  "npm ci",
  "npm run setup",
  "docker compose up -d postgres migrate",
  "npm run quickstart -- --detach",
  "npm run cli -- demo --scenario off-by-one",
  "```",
].join("\n");

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

describe("R5-04 (A1 C4 / A2 C5): clone-bound OS identity before every signal, no cmdline fallback, and pre-SIGKILL re-verification", () => {
  it("never falls back to cmdline substring after quickstart --stop rejects recycled PID, and never kills lsof-only PID without clone-bound identity", async () => {
    const repoDir = tmp("r5-04-no-cmdline-fallback");
    // Spawn a real dummy sleeper process that looks like `src/main.ts` in readProcessIdentity but has a DIFFERENT os_start_time!
    const innocent = spawn(process.argv[0] ?? "node", ["-e", "setInterval(() => {}, 1000);"], {
      detached: true,
      stdio: "ignore",
    });
    innocent.unref();
    const innocentPid = innocent.pid!;
    let clonePath = "";

    try {
      const res = await onboardingMod.runOnboardingCheck({
        repoDir,
        readmeText: VALID_README,
        offline: true,
        cloneRepo: (_src, dest) => {
          clonePath = dest;
          mkdirSync(join(dest, "data"), { recursive: true });
        },
        execScript: async ({ cwd }) => {
          // Write quickstart.pid + quickstart.meta.json with OLD_START_TIME while live PID has NEW_RECYCLED_TIME
          writeFileSync(join(cwd, "data/quickstart.pid"), `${String(innocentPid)}\n`);
          writeFileSync(
            join(cwd, "data/quickstart.meta.json"),
            JSON.stringify({ pid: innocentPid, os_start_time: "OLD_START_TIME", instance_id: "inst-old" }),
          );
          return { exitCode: 1, timedOut: false, sigint: false, stdout: "", stderr: "script failed" };
        },
        cleanupCompose: () => ({ status: 0 }),
        runOrphanScanCmd: () => ({ status: 0, stdout: `p${String(innocentPid)}\n`, stderr: "" }),
        // Simulates another CI Medic instance (same cmdline `src/main.ts`, DIFFERENT os_start_time!)
        readProcessIdentity: (p) =>
          p === innocentPid
            ? { command: "node --experimental-strip-types src/main.ts", os_start_time: "NEW_RECYCLED_TIME" }
            : null,
      });

      expect(res.exitCode).not.toBe(0);
      // CRITICAL: innocent process MUST STILL BE ALIVE (never signaled via cmdline fallback!)
      expect(isAlive(innocentPid)).toBe(true);
      expect(existsSync(clonePath)).toBe(true);
    } finally {
      try {
        process.kill(innocentPid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  });

  it("ignores supervisor-hosts.jsonl entries whose cwd belongs to a different clone directory", async () => {
    const repoDir = tmp("r5-04-other-clone-cwd");
    const otherClone = tmp("r5-04-unrelated-clone");
    const otherHost = spawn(process.argv[0] ?? "node", ["-e", "setInterval(() => {}, 1000);"], {
      detached: true,
      stdio: "ignore",
    });
    otherHost.unref();
    const otherPid = otherHost.pid!;

    try {
      await onboardingMod.runOnboardingCheck({
        repoDir,
        readmeText: VALID_README,
        offline: true,
        cloneRepo: (_src, dest) => {
          mkdirSync(join(dest, "data"), { recursive: true });
        },
        execScript: async ({ env }) => {
          const journal = env["CIMEDIC_SUPERVISOR_HOST_RECORD"];
          if (journal) {
            // Entry belongs to `otherClone`, NOT this onboarding run's cloneDir!
            appendFileSync(
              journal,
              `${JSON.stringify({ pid: otherPid, os_start_time: "OTHER_CLONE_START", cwd: otherClone })}\n`,
            );
          }
          return { exitCode: 0, timedOut: false, sigint: false, stdout: "ok", stderr: "" };
        },
        cleanupCompose: () => ({ status: 0 }),
        runOrphanScanCmd: () => ({ status: 0, stdout: "", stderr: "" }),
        readProcessIdentity: (p) =>
          p === otherPid
            ? { command: "node --experimental-strip-types src/main.ts", os_start_time: "OTHER_CLONE_START" }
            : null,
      });

      // CRITICAL: other clone's host MUST STILL BE ALIVE (filtered out by cwd !== canonicalCloneDir!)
      expect(isAlive(otherPid)).toBe(true);
    } finally {
      try {
        process.kill(otherPid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  });

  it("re-verifies OS start identity immediately BEFORE SIGKILL and skips SIGKILL if PID identity changed after SIGTERM", async () => {
    const terminateVerifiedOrphanPid = (onboardingMod as unknown as {
      terminateVerifiedOrphanPid?: (
        pid: number,
        record: { pid: number; os_start_time?: string } | undefined,
        readIdentity: (p: number) => { command: string; os_start_time: string } | null,
        maxWaitMs?: number,
        hooks?: {
          killFn?: (p: number, sig: string | number) => boolean;
          isAliveFn?: (p: number) => boolean;
        },
      ) => Promise<boolean>;
    }).terminateVerifiedOrphanPid;
    expect(typeof terminateVerifiedOrphanPid).toBe("function");

    const signals: Array<string | number> = [];
    let termSent = false;
    const ok = await terminateVerifiedOrphanPid!(
      61234,
      { pid: 61234, os_start_time: "ORIGINAL_START_TIME" },
      () => ({
        command: "node src/main.ts",
        // Identity changes AFTER SIGTERM is sent (simulating PID recycling between SIGTERM and SIGKILL!)
        os_start_time: termSent ? "RECYCLED_NEW_START_TIME" : "ORIGINAL_START_TIME",
      }),
      120,
      {
        killFn: (_p, sig) => {
          signals.push(sig);
          if (sig === "SIGTERM") termSent = true;
          return true;
        },
        isAliveFn: () => true,
      },
    );

    expect(ok).toBe(false);
    expect(signals).toEqual(["SIGTERM"]); // MUST NOT escalate to SIGKILL after identity changed!
  });
});
