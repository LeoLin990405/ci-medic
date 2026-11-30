// R12-04 (A1 #6 / A2 #5, Imp #2) Canon TDD reproduction tests:
// 1. Kernel-pinned `data/` directory handle across `quickstart` operation mutex, PID/meta/recovery/lock writes,
//    and lockfile/pidfile cleanup so swapping `data/` to an external symlink or replacing it with a different
//    directory mid-flight causes ZERO writes or deletes outside the bound `data/` directory.
// 2. Bounded process-group `runBoundedComposeDown` (detached `spawn`, `SIGTERM -> SIGKILL` to `-pgid`) that
//    terminates an unresponsive `compose down -v` leader and all same-group descendants within deadline, drains
//    leftover descendants when the leader exits early, and wires cleanly through async `cleanupCompose` in
//    `runOnboardingCheck`.
// 3. Scrubbing setup-created `.env` / `.env.*` secret files inside preserved `cloneDir` on onboarding cleanup
//    failure while keeping `cloneDir`, `.env.example`, recovery identity files (`data/quickstart.*`,
//    `workRoot/supervisor-hosts.jsonl`), and any external symlink targets completely intact.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import * as onbMod from "../../../src/control/adapters/cli/onboarding-check.js";
import { runQuickstart } from "../../../src/control/adapters/cli/quickstart.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

const VALID_README = [
  "# Demo",
  "",
  "## Quickstart",
  "",
  "```bash onboarding",
  "npm run setup",
  "docker compose up -d postgres migrate",
  "npm run quickstart -- --detach",
  "npm run cli -- demo --scenario off-by-one",
  "```",
  "",
].join("\n");

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

describe("R12-04 (A1 #6 / A2 #5): pinned quickstart data/ handle, bounded compose process-group teardown, and preserved-clone .env scrub", () => {
  it("pins quickstart data/ directory handle across operation mutex and PID/meta/lock writes so swapping data/ to an external symlink or replacement directory causes ZERO writes or deletes outside bound data/", async () => {
    // Subcase A: Swap `repoDir/data` -> symlink to `outsideDir` RIGHT AFTER initial `assertNoSymlinkSubdir`
    // (during `validateEnv`) and BEFORE `acquireOperationMutex` creates `quickstart.op.flock` / `quickstart.op.lock`.
    const repoA = tmp("r12-04-qs-swap-pre-mutex");
    const outsideA = tmp("r12-04-outside-a");
    mkdirSync(join(repoA, "data"), { recursive: true });
    let spawnedA = 0;

    const resA = await runQuickstart({
      repoDir: repoA,
      args: ["--detach"],
      env: {},
      validateEnv: async () => {
        // TOCTOU race right between `assertNoSymlinkSubdir` and `acquireOperationMutex`:
        renameSync(join(repoA, "data"), join(repoA, "data-original"));
        symlinkSync(outsideA, join(repoA, "data"));
        return { ok: true, apiUrl: "http://127.0.0.1:8787" };
      },
      spawnHost: () => {
        spawnedA += 1;
        return { pid: 55101, kill: () => {}, waitExit: async () => true };
      },
      readProcessIdentity: () => ({ command: "node src/main.ts", os_start_time: "Sat Nov 28 15:30:00 2026" }),
      isPidAlive: () => false,
      pollReady: async () => true,
    });

    expect(resA.exitCode).toBe(1);
    expect(spawnedA).toBe(0);
    // CRITICAL: ZERO files created inside `outsideA` (neither quickstart.op.flock nor quickstart.op.lock)!
    expect(readdirSync(outsideA)).toEqual([]);

    // Subcase B1: Swap `repoDir/data` -> symlink to `outsideB` AFTER `acquireOperationMutex` succeeds
    // (during `onAfterSpawnBeforePersist`) with a pre-existing victim `outsideB/quickstart.op.lock`:
    // MUST reject writes, terminate host, and NEVER delete `outsideB/quickstart.op.lock` on mutex release!
    const repoB1 = tmp("r12-04-qs-swap-post-mutex-sym");
    const outsideB1 = tmp("r12-04-outside-b1");
    const victimOpLock = join(outsideB1, "quickstart.op.lock");
    writeFileSync(victimOpLock, "VICTIM_DO_NOT_DELETE\n");
    mkdirSync(join(repoB1, "data"), { recursive: true });
    let killedB1 = 0;

    const resB1 = await runQuickstart({
      repoDir: repoB1,
      args: ["--detach"],
      env: {},
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      spawnHost: () => ({
        pid: 55102,
        kill: () => {
          killedB1 += 1;
        },
        waitExit: async () => true,
      }),
      onAfterSpawnBeforePersist: () => {
        renameSync(join(repoB1, "data"), join(repoB1, "data-original"));
        symlinkSync(outsideB1, join(repoB1, "data"));
      },
      readProcessIdentity: () => ({ command: "node src/main.ts", os_start_time: "Sat Nov 28 15:30:01 2026" }),
      isPidAlive: () => false,
      pollReady: async () => true,
    });

    expect(resB1.exitCode).toBe(1);
    expect(killedB1).toBeGreaterThanOrEqual(1);
    expect(existsSync(victimOpLock)).toBe(true);
    expect(readFileSync(victimOpLock, "utf8")).toBe("VICTIM_DO_NOT_DELETE\n");
    expect(existsSync(join(outsideB1, "quickstart.pid"))).toBe(false);
    expect(existsSync(join(outsideB1, "quickstart.meta.json"))).toBe(false);

    // Subcase B2: Replace `repoDir/data` with a DIFFERENT real directory (different inode!) AFTER mutex acquisition:
    // Pinned `(dev, ino)` check on `data/` MUST reject writing PID/meta into the swapped directory!
    const repoB2 = tmp("r12-04-qs-swap-post-mutex-dir");
    mkdirSync(join(repoB2, "data"), { recursive: true });
    mkdirSync(join(repoB2, "data-impostor"), { recursive: true });
    let killedB2 = 0;

    const resB2 = await runQuickstart({
      repoDir: repoB2,
      args: ["--detach"],
      env: {},
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      spawnHost: () => ({
        pid: 55103,
        kill: () => {
          killedB2 += 1;
        },
        waitExit: async () => true,
      }),
      onAfterSpawnBeforePersist: () => {
        renameSync(join(repoB2, "data"), join(repoB2, "data-original"));
        renameSync(join(repoB2, "data-impostor"), join(repoB2, "data"));
      },
      readProcessIdentity: () => ({ command: "node src/main.ts", os_start_time: "Sat Nov 28 15:30:02 2026" }),
      isPidAlive: () => false,
      pollReady: async () => true,
    });

    expect(resB2.exitCode).toBe(1);
    expect(killedB2).toBeGreaterThanOrEqual(1);
    expect(existsSync(join(repoB2, "data", "quickstart.pid"))).toBe(false);
    expect(existsSync(join(repoB2, "data", "quickstart.meta.json"))).toBe(false);
  });

  it("terminates an unresponsive compose down -v process group via SIGTERM -> SIGKILL (-pgid) and reaps descendants within bounded deadline", async () => {
    const runBoundedComposeDown = (
      onbMod as unknown as {
        runBoundedComposeDown?: (
          cmdPath: string,
          args: readonly string[],
          cwd: string,
          env: Record<string, string>,
          timeoutMs?: number,
          killGraceMs?: number,
        ) => Promise<{ status: number; stderr?: string }>;
      }
    ).runBoundedComposeDown;
    expect(typeof runBoundedComposeDown, "runBoundedComposeDown must be exported from onboarding-check.ts").toBe(
      "function",
    );

    const workDir = tmp("r12-04-compose-pgid");
    const pidsFile = join(workDir, "pids.json");
    const hangScript = join(workDir, "hang-compose.mjs");
    writeFileSync(
      hangScript,
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        'process.on("SIGTERM", () => {});',
        'const child = spawn(process.execPath, ["-e", \'process.on("SIGTERM", () => {}); setInterval(() => {}, 60000);\'], { stdio: "ignore" });',
        `writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ leader: process.pid, child: child.pid }));`,
        "setInterval(() => {}, 60000);",
      ].join("\n"),
    );

    let recordedPids: { leader: number; child: number } | null = null;
    try {
      const t0 = Date.now();
      const res = await runBoundedComposeDown!(
        process.execPath,
        [hangScript],
        workDir,
        { PATH: "/usr/bin:/bin" },
        450,
        350,
      );
      const elapsedMs = Date.now() - t0;

      expect(res.status).not.toBe(0);
      expect(res.stderr ?? "").toMatch(/timed out|timeout/i);
      expect(elapsedMs).toBeLessThan(4000);
      expect(existsSync(pidsFile)).toBe(true);
      recordedPids = JSON.parse(readFileSync(pidsFile, "utf8")) as { leader: number; child: number };
      expect(recordedPids.leader).toBeGreaterThan(0);
      expect(recordedPids.child).toBeGreaterThan(0);
      expect(isPidAlive(recordedPids.leader)).toBe(false);
      expect(isPidAlive(recordedPids.child)).toBe(false);
    } finally {
      if (recordedPids) {
        for (const p of [recordedPids.child, recordedPids.leader]) {
          if (isPidAlive(p)) {
            try {
              process.kill(p, "SIGKILL");
            } catch {
              // ignore
            }
          }
        }
      }
    }

    // Subcase B: Leader exits 0 immediately while leaving a same-group background descendant alive -> MUST reap descendant!
    const leakPidsFile = join(workDir, "leak-pids.json");
    const leakScript = join(workDir, "leak-compose.mjs");
    writeFileSync(
      leakScript,
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        'const child = spawn(process.execPath, ["-e", \'setInterval(() => {}, 60000);\'], { stdio: "ignore" });',
        "child.unref();",
        `writeFileSync(${JSON.stringify(leakPidsFile)}, JSON.stringify({ leader: process.pid, child: child.pid }));`,
        "process.exit(0);",
      ].join("\n"),
    );

    let leakPids: { leader: number; child: number } | null = null;
    try {
      const leakRes = await runBoundedComposeDown!(
        process.execPath,
        [leakScript],
        workDir,
        { PATH: "/usr/bin:/bin" },
        2000,
        400,
      );
      expect(existsSync(leakPidsFile)).toBe(true);
      leakPids = JSON.parse(readFileSync(leakPidsFile, "utf8")) as { leader: number; child: number };
      expect(isPidAlive(leakPids.child)).toBe(false);
      expect(leakRes.status).toBe(0);
    } finally {
      if (leakPids && isPidAlive(leakPids.child)) {
        try {
          process.kill(leakPids.child, "SIGKILL");
        } catch {
          // ignore
        }
      }
    }

    // Subcase C: `runOnboardingCheck` MUST await async `cleanupCompose` cleanly.
    let asyncComposeDone = false;
    const onbRes = await onbMod.runOnboardingCheck({
      repoDir: workDir,
      readmeText: VALID_README,
      offline: true,
      cloneRepo: (_src, dst) => {
        mkdirSync(dst, { recursive: true });
      },
      execScript: async () => ({
        exitCode: 0,
        timedOut: false,
        sigint: false,
        stdout: "ok\n",
        stderr: "",
        groupExited: true,
      }),
      cleanupCompose: (async () => {
        await new Promise((r) => setTimeout(r, 20));
        asyncComposeDone = true;
        return { status: 0, stderr: "" };
      }) as unknown as NonNullable<onbMod.OnboardingCheckOptions["cleanupCompose"]>,
      runOrphanScanCmd: () => ({ status: 1, stdout: "", stderr: "" }),
    });
    expect(asyncComposeDone).toBe(true);
    expect(onbRes.exitCode, onbRes.stderr).toBe(0);
  }, 15_000);

  it("scrubs setup-created .env secret files inside preserved cloneDir on onboarding cleanup failure while keeping cloneDir, .env.example, and recovery identity files intact", async () => {
    const repoDir = tmp("r12-04-env-scrub-repo");
    const outsideDir = tmp("r12-04-env-scrub-outside");
    const outsideVictim = join(outsideDir, "outside-secret.txt");
    writeFileSync(outsideVictim, "OUTSIDE_TARGET_MUST_STAY\n");

    const fakeAnthropicKey = `sk-ant-api03-${"S".repeat(48)}`;
    const fakePgPass = "pg_super_secret_password_R12_04";
    const fakeAdminTok = "tok_admin_super_secret_R12_04";
    const fakeOpenAiKey = `sk-proj-${"O".repeat(40)}`;

    let preservedCloneDir = "";
    let supervisorJournalPath = "";

    try {
      const res = await onbMod.runOnboardingCheck({
        repoDir,
        readmeText: VALID_README,
        offline: false,
        keyEnvName: "ANTHROPIC_API_KEY",
        keyEnvValue: fakeAnthropicKey,
        cloneRepo: (_src, dest) => {
          preservedCloneDir = dest;
          mkdirSync(join(dest, "data"), { recursive: true });
          writeFileSync(
            join(dest, ".env"),
            [
              `ANTHROPIC_API_KEY=${fakeAnthropicKey}`,
              `PG_APP_PASSWORD=${fakePgPass}`,
              `CIMEDIC_TOKEN_ADMIN=${fakeAdminTok}`,
              "",
            ].join("\n"),
            { mode: 0o600 },
          );
          writeFileSync(join(dest, ".env.local"), `OPENAI_API_KEY=${fakeOpenAiKey}\n`, { mode: 0o600 });
          writeFileSync(join(dest, ".env.example"), "ANTHROPIC_API_KEY=your-key-here\n");
          symlinkSync(outsideVictim, join(dest, ".env.linked"));
          writeFileSync(join(dest, "data/quickstart.pid"), "55199\n");
          writeFileSync(
            join(dest, "data/quickstart.meta.json"),
            JSON.stringify({
              schema_version: 2,
              pid: 55199,
              instance_id: "qs-r12-04-keep",
              os_start_time: "Sat Nov 28 15:31:00 2026",
              cwd: dest,
            }),
          );
          writeFileSync(
            join(dest, "data/quickstart.recovery.json"),
            JSON.stringify({
              schema_version: 2,
              pid: 55199,
              instance_id: "qs-r12-04-keep",
              os_start_time: "Sat Nov 28 15:31:00 2026",
              cwd: dest,
              reason: "test recovery",
            }),
          );
        },
        execScript: async ({ env }) => {
          supervisorJournalPath = env["CIMEDIC_SUPERVISOR_HOST_RECORD"] ?? "";
          if (supervisorJournalPath) {
            writeFileSync(
              supervisorJournalPath,
              `${JSON.stringify({
                pid: 55199,
                os_start_time: "Sat Nov 28 15:31:00 2026",
                cwd: preservedCloneDir,
                instance_id: "qs-r12-04-keep",
              })}\n`,
            );
          }
          return { exitCode: 0, timedOut: false, sigint: false, stdout: "ok\n", stderr: "", groupExited: true };
        },
        stopHostPid: async () => false,
        cleanupCompose: () => ({
          status: 1,
          stderr: `compose down failed with leaked ${fakePgPass} and ${fakeAdminTok}`,
        }),
        runOrphanScanCmd: () => ({ status: 1, stdout: "", stderr: "" }),
      });

      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("ONBOARDING FAIL cleanup failed");
      expect(res.stderr).not.toContain(fakeAnthropicKey);
      expect(res.stderr).not.toContain(fakePgPass);
      expect(res.stderr).not.toContain(fakeAdminTok);

      // Preserved clone directory + recovery identity files + template `.env.example` MUST remain intact:
      expect(existsSync(preservedCloneDir)).toBe(true);
      expect(existsSync(join(preservedCloneDir, ".env.example"))).toBe(true);
      expect(existsSync(join(preservedCloneDir, "data/quickstart.pid"))).toBe(true);
      expect(existsSync(join(preservedCloneDir, "data/quickstart.meta.json"))).toBe(true);
      expect(existsSync(join(preservedCloneDir, "data/quickstart.recovery.json"))).toBe(true);
      expect(supervisorJournalPath.length).toBeGreaterThan(0);
      expect(existsSync(supervisorJournalPath)).toBe(true);

      // Setup-created secret files `.env` and `.env.local` MUST be scrubbed from preserved cloneDir!
      expect(existsSync(join(preservedCloneDir, ".env"))).toBe(false);
      expect(existsSync(join(preservedCloneDir, ".env.local"))).toBe(false);

      // Symlinked `.env.linked` MUST NOT follow/delete external victim target!
      expect(existsSync(outsideVictim)).toBe(true);
      expect(readFileSync(outsideVictim, "utf8")).toBe("OUTSIDE_TARGET_MUST_STAY\n");
      expect(lstatSync(join(preservedCloneDir, ".env.linked")).isSymbolicLink()).toBe(true);
    } finally {
      if (preservedCloneDir && existsSync(dirname(preservedCloneDir))) {
        rmSync(dirname(preservedCloneDir), { recursive: true, force: true });
      }
    }
  });
});
