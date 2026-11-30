// R4-6 Canon TDD reproduction tests for A1-C7 / A2-C4:
// 1. Supervisor-owned host ownership record allows default onboarding cleanup to verify & stop a detached host
//    even when quickstart.pid was NEVER written yet (exercising the real default discovery + stop path).
// 2. Any orphan discovery failure or timeout fails closed (NEVER treated as 0 orphans and NEVER deletes cloneDir).
// 3. SIGINT handler covers the ENTIRE lifecycle (clone -> script -> host stop -> compose down -v -> temp dir cleanup)
//    and is only unregistered AFTER all cleanup finishes.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runOnboardingCheck } from "../../../src/control/adapters/cli/onboarding-check.js";
import { defaultReadProcessCwd, defaultReadProcessIdentity } from "../../../src/control/adapters/cli/quickstart.js";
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

describe("R4-6 (A1-C7 / A2-C4): supervisor host identity without pidfile, fail-closed orphan discovery, and full-lifecycle SIGINT", () => {
  it("default cleanup verifies and stops a real detached host via supervisor host record even when quickstart.pid does not exist", async () => {
    const repoDir = tmp("r4-6-supervisor-orphan");
    let spawnedPid = 0;
    let recordedPath = "";
    let clonePath = "";

    const fallbackStart = new Map<number, string>();
    const readProcId = (p: number) => {
      const real = defaultReadProcessIdentity(p);
      if (real) return real;
      let ts = fallbackStart.get(p);
      if (!ts) {
        ts = `sandbox-start-${String(p)}`;
        fallbackStart.set(p, ts);
      }
      return {
        command: "node --experimental-strip-types src/main.ts",
        os_start_time: ts,
        cwd: defaultReadProcessCwd(p) ?? clonePath,
      };
    };

    try {
      const res = await runOnboardingCheck({
        repoDir,
        readmeText: VALID_README,
        offline: true,
        cloneRepo: (_src, dest) => {
          clonePath = dest;
          mkdirSync(join(dest, "src"), { recursive: true });
          writeFileSync(
            join(dest, "src/main.ts"),
            'process.on("SIGTERM", () => process.exit(0));\nsetInterval(() => {}, 1000);\n',
          );
        },
        execScript: async ({ cwd, env }) => {
          recordedPath = env["CIMEDIC_SUPERVISOR_HOST_RECORD"] ?? "";
          // Spawn a real detached host WITHOUT creating data/quickstart.pid!
          const child = spawn(process.argv[0] ?? "node", ["--experimental-strip-types", "src/main.ts"], {
            cwd,
            detached: true,
            stdio: "ignore",
          });
          child.unref();
          spawnedPid = child.pid ?? 0;
          const ident = readProcId(spawnedPid);
          if (recordedPath) {
            appendFileSync(
              recordedPath,
              `${JSON.stringify({ pid: spawnedPid, os_start_time: ident?.os_start_time ?? "", cwd })}\n`,
            );
          }
          return { exitCode: 1, timedOut: false, sigint: false, stdout: "", stderr: "interrupted before pidfile" };
        },
        cleanupCompose: () => ({ status: 0 }),
        runOrphanScanCmd: () => ({ status: 1, stdout: "", stderr: "" }),
        readProcessIdentity: readProcId,
      } as Parameters<typeof runOnboardingCheck>[0]);

      expect(recordedPath.length).toBeGreaterThan(0);
      expect(spawnedPid).toBeGreaterThan(0);
      expect(res.exitCode).toBe(1);
      // Default cleanup MUST have stopped the pidfile-less detached host AND verified exit!
      expect(isAlive(spawnedPid)).toBe(false);
      expect(existsSync(clonePath)).toBe(false);
    } finally {
      if (spawnedPid > 0 && isAlive(spawnedPid)) {
        try {
          process.kill(spawnedPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
    }
  });

  it("fails closed and preserves cloneDir when default orphan host discovery command errors or times out", async () => {
    const repoDir = tmp("r4-6-discovery-fail");
    let clonePath = "";

    const res = await runOnboardingCheck({
      repoDir,
      readmeText: VALID_README,
      offline: true,
      cloneRepo: (_src, dest) => {
        clonePath = dest;
        mkdirSync(dest, { recursive: true });
      },
      execScript: async () => ({ exitCode: 0, timedOut: false, sigint: false, stdout: "ok", stderr: "" }),
      cleanupCompose: () => ({ status: 0 }),
      // Simulate default lsof discovery command failing/timing out
      runOrphanScanCmd: () => ({ status: null, stdout: "", stderr: "ETIMEDOUT", error: new Error("lsof timed out") }),
    } as Parameters<typeof runOnboardingCheck>[0]);

    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toMatch(/cleanup failed/i);
    expect(existsSync(clonePath)).toBe(true);
  });

  it("keeps SIGINT handler active from clone through host stop, compose down, and temp dir cleanup, unregistering only after all cleanup completes", async () => {
    const repoDir = tmp("r4-6-full-sigint");
    let clonePath = "";
    const beforeListeners = process.listeners("SIGINT").length;
    let listenersDuringClone = 0;
    let listenersDuringCompose = 0;
    let composeCompleted = false;

    const res = await runOnboardingCheck({
      repoDir,
      readmeText: VALID_README,
      offline: true,
      cloneRepo: (_src, dest) => {
        clonePath = dest;
        mkdirSync(dest, { recursive: true });
        listenersDuringClone = process.listeners("SIGINT").length;
      },
      execScript: async () => ({ exitCode: 0, timedOut: false, sigint: false, stdout: "ok", stderr: "" }),
      cleanupCompose: () => {
        listenersDuringCompose = process.listeners("SIGINT").length;
        // Fire SIGINT during compose cleanup! Must NOT abort cleanup prematurely; must complete and exit 130.
        process.emit("SIGINT");
        composeCompleted = true;
        return { status: 0 };
      },
      findOrphanHosts: () => [],
    });

    const afterListeners = process.listeners("SIGINT").length;
    expect(listenersDuringClone).toBeGreaterThan(beforeListeners);
    expect(listenersDuringCompose).toBeGreaterThan(beforeListeners);
    expect(afterListeners).toBe(beforeListeners);
    expect(composeCompleted).toBe(true);
    expect(res.exitCode).toBe(130);
    expect(existsSync(clonePath)).toBe(false);
  });
});
