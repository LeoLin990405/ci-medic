// R3-7 (A1-C7 / A2-C7) & R3-8 (A1-C8 / A2-C9) Canon TDD reproduction tests:
// - Onboarding: timeout & SIGINT decouple from child `close` (lingering descendant holding stdout/stderr open cannot hang);
//   orphan detached host spawned before `quickstart.pid` publish is detected and cleaned up (or clone preserved on failure);
//   throwing `stopHostPid` NEVER skips `cleanupCompose`, always preserves clone, and exits non-zero.
// - Safe-path / Trap / Demo: symlinked `tests/trap-pack` root (or intermediate `tests` dir) is rejected without writing outside;
//   demo rejects symlinked `data`, `data/demo`, or target `data/demo/<ts>.log` without modifying outside sentinel file.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runDemo } from "../../../src/control/adapters/cli/demo.js";
import { runOnboardingCheck } from "../../../src/control/adapters/cli/onboarding-check.js";
import { generateTrapReport, reconcileTrapPack } from "../../../src/control/adapters/cli/trap/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { ID } from "../../helpers/builders.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const realReadme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

describe("R3-7 (A1-C7 / A2-C7): onboarding decoupled cleanup state machine, orphan host tracking, and isolated cleanup steps", () => {
  it("runs cleanupCompose even when stopHostPid throws, preserves clone, and exits non-zero", async () => {
    let composeCalled = 0;
    let capturedCloneDir = "";
    const res = await runOnboardingCheck({
      repoDir: REPO_ROOT,
      readmeText: realReadme,
      offline: true,
      cloneRepo: (_src, dest) => {
        capturedCloneDir = dest;
        mkdirSync(join(dest, "data"), { recursive: true });
        writeFileSync(join(dest, "data/quickstart.pid"), "61234\n");
      },
      execScript: async () => ({ exitCode: 1, timedOut: false, sigint: false, stdout: "", stderr: "boom\n" }),
      stopHostPid: async () => {
        throw new Error("simulated stopHostPid crash");
      },
      cleanupCompose: () => {
        composeCalled += 1;
        return { status: 0 };
      },
      runOrphanScanCmd: () => ({ status: 1, stdout: "", stderr: "" }),
    });

    try {
      expect(composeCalled).toBe(1);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("ONBOARDING FAIL cleanup failed");
      expect(existsSync(capturedCloneDir)).toBe(true);
    } finally {
      if (capturedCloneDir && existsSync(capturedCloneDir)) {
        rmSync(join(capturedCloneDir, ".."), { recursive: true, force: true });
      }
    }
  });

  it("detects and stops an orphan host spawned before quickstart.pid publish (and preserves clone if stop fails)", async () => {
    let orphanStoppedPid = 0;
    let capturedCloneDir = "";
    const resFail = await runOnboardingCheck({
      repoDir: REPO_ROOT,
      readmeText: realReadme,
      offline: true,
      cloneRepo: (_src, dest) => {
        capturedCloneDir = dest;
        mkdirSync(join(dest, "data"), { recursive: true });
        // Deliberately NO data/quickstart.pid — interrupted between spawn and pidfile publish!
      },
      execScript: async () => ({ exitCode: 1, timedOut: true, sigint: false, stdout: "", stderr: "" }),
      findOrphanHosts: () => [62345],
      stopHostPid: async (pid) => {
        orphanStoppedPid = pid;
        return false; // unconfirmed stop -> MUST preserve clone!
      },
      cleanupCompose: () => ({ status: 0 }),
    } as Parameters<typeof runOnboardingCheck>[0]);

    try {
      expect(orphanStoppedPid).toBe(62345);
      expect(resFail.exitCode).toBe(1);
      expect(resFail.stderr).toContain("ONBOARDING FAIL cleanup failed");
      expect(existsSync(capturedCloneDir)).toBe(true);
    } finally {
      if (capturedCloneDir && existsSync(capturedCloneDir)) {
        rmSync(join(capturedCloneDir, ".."), { recursive: true, force: true });
      }
    }
  });

  it("defaultExecScript does not hang when a detached descendant keeps stdout/stderr open past timeout", async () => {
    // Exported helper check or direct runOnboardingCheck with real defaultExecScript using a quick custom script via execScript/defaultExecScript:
    // Use a minimal fake README where onboarding commands can be overridden or test exported runBoundedBashScript directly!
    const mod = (await import("../../../src/control/adapters/cli/onboarding-check.js")) as unknown as {
      runBoundedOnboardingScript?: (args: {
        script: string;
        cwd: string;
        env: Record<string, string | undefined>;
        timeoutMs: number;
        cleanupWaitMs?: number;
        pipeDrainMs?: number;
      }) => Promise<{ exitCode: number; timedOut: boolean; sigint: boolean; groupExited?: boolean }>;
    };
    expect(typeof mod.runBoundedOnboardingScript).toBe("function");

    const workDir = tmp("r3-7-lingering-pipe");
    // Spawn a subshell that exits immediately while leaving a background process holding stdout open (fd 1) for 10s!
    // In a naive `child.on("close")`-only implementation, this hangs for 10s!
    const started = Date.now();
    const res = await mod.runBoundedOnboardingScript!({
      script: "(sleep 10 &) ; sleep 10",
      cwd: workDir,
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      timeoutMs: 120,
      cleanupWaitMs: 400,
      pipeDrainMs: 100,
    });
    const elapsed = Date.now() - started;
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).not.toBe(0);
    expect(elapsed).toBeLessThan(2000);
  }, 4000);
});

describe("R3-8 (A1-C8 / A2-C9): trusted-root anchoring for Trap Pack and symlink-safe O_NOFOLLOW transcript writes in Demo", () => {
  it("rejects symlinked tests/trap-pack root (or intermediate tests dir) without writing RESULTS.md outside workspace", () => {
    const fakeRepo = tmp("r3-8-repo");
    const outsideTarget = tmp("r3-8-outside-trap");
    const inbox = join(outsideTarget, "inbox");
    mkdirSync(inbox, { recursive: true });
    const body = "outside trap\n";
    const h = sha256(body);
    writeFileSync(join(inbox, "t1.md"), body);
    writeFileSync(join(inbox, "INVENTORY.json"), JSON.stringify({ files: [{ path: "t1.md", sha256: h }] }));
    writeFileSync(
      join(outsideTarget, "manifest.json"),
      JSON.stringify({
        items: [
          {
            id: "trap-1",
            source_file: "inbox/t1.md",
            source_sha256: h,
            category: "PRD-S9",
            entry: "log",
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

    // Replace <fakeRepo>/tests/trap-pack with a symlink pointing outside the workspace!
    mkdirSync(join(fakeRepo, "tests"), { recursive: true });
    const symlinkTrapDir = join(fakeRepo, "tests/trap-pack");
    symlinkSync(outsideTarget, symlinkTrapDir);

    const recon = reconcileTrapPack({ trapDir: symlinkTrapDir, repoRoot: fakeRepo } as Parameters<typeof reconcileTrapPack>[0]);
    expect(recon.ok).toBe(false);
    expect(recon.exitCode).toBe(2);
    expect(recon.errors.join("\n")).toMatch(/symlink/i);

    const rep = generateTrapReport({ trapDir: symlinkTrapDir, repoRoot: fakeRepo, write: true } as Parameters<typeof generateTrapReport>[0]);
    expect(rep.ok).toBe(false);
    expect(rep.exitCode).toBe(2);
    expect(existsSync(join(outsideTarget, "RESULTS.md"))).toBe(false);
  });

  it("demo rejects symlinked dataDir, data/demo dir, and target transcript file without overwriting outside sentinel", async () => {
    const outsideDir = tmp("r3-8-demo-outside");
    const sentinelFile = join(outsideDir, "sentinel.log");
    writeFileSync(sentinelFile, "OUTSIDE_INTACT\n");

    const sha = "a".repeat(40);
    const snap = [{ path: ".sentinel", kind: "file" as const, sha256: sha256("x"), size: "1", inode: "1", ctime_ns: "1" }];
    const port = {
      getHostBuildSha: async () => sha,
      prepareScenario: async () => ({ testsBefore: snap }),
      runScenario: async () => ({
        goalId: ID.goal,
        state: "finished" as const,
        outcome: "fixed",
        stopReason: null,
        events: buildSmallFixedEventStream({ goalId: ID.goal }),
        testsAfter: snap,
      }),
    };

    // Case 1: data/demo itself is a symlink to outsideDir
    {
      const dataDir = tmp("r3-8-demo-symlink-subdir");
      symlinkSync(outsideDir, join(dataDir, "demo"));
      const res = await runDemo({
        systemSha: sha,
        dataDir,
        scenario: "off-by-one",
        nowIso: () => "2026-11-28T05:00:00.000Z",
        port,
      });
      expect(res.exitCode).not.toBe(0);
      expect(existsSync(join(outsideDir, "2026-11-28T05-00-00-000Z.log"))).toBe(false);
    }

    // Case 2: data/demo/<ts>.log is a pre-planted symlink pointing to sentinelFile
    {
      const dataDir = tmp("r3-8-demo-symlink-file");
      mkdirSync(join(dataDir, "demo"), { recursive: true });
      symlinkSync(sentinelFile, join(dataDir, "demo/2026-11-28T05-00-00-000Z.log"));
      const res = await runDemo({
        systemSha: sha,
        dataDir,
        scenario: "off-by-one",
        nowIso: () => "2026-11-28T05:00:00.000Z",
        port,
      });
      expect(res.exitCode).not.toBe(0);
      expect(readFileSync(sentinelFile, "utf8")).toBe("OUTSIDE_INTACT\n");
    }

    // Case 3: dataDir itself is a symlink to outsideDir
    {
      const repoDir = tmp("r3-8-demo-symlink-root");
      const linkedData = join(repoDir, "data");
      symlinkSync(outsideDir, linkedData);
      const res = await runDemo({
        systemSha: sha,
        dataDir: linkedData,
        repoRoot: repoDir,
        scenario: "off-by-one",
        nowIso: () => "2026-11-28T05:00:00.000Z",
        port,
      } as Parameters<typeof runDemo>[0]);
      expect(res.exitCode).not.toBe(0);
      expect(existsSync(join(outsideDir, "demo"))).toBe(false);
    }
  });
});
