// R9-04 (Auditor 1 #4 / Auditor 2 #5 / C6-SBX-02, 02a[i], R44b②, R44c②, C1-CON-15):
// 1. Review / trusted commands use a read-only Seatbelt profile that denies file-write* inside the
//    snapshot tree (never sharing Worker's writable treeDir allow-rule).
// 2. ALL possibly-executed endings — including release() timeout/rejection followed by an exited
//    group result — MUST funnel through group-empty confirmation AND post-exit snapshot re-verification,
//    discarding output and recording refused{snapshot_mismatch} when the snapshot drifted!
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildSeatbeltPolicy,
  computeDirectoryTreeHashSync,
  createTrustedCommandRunner,
  probeSeatbelt,
  readLifecycle,
  type RunTrustedCommandResult,
  type TrustedLockEntry,
} from "../../../src/execution/index.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function chmodWritableRecursive(dir: string): void {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      fs.chmodSync(dir, 0o700);
      for (const name of fs.readdirSync(dir)) {
        chmodWritableRecursive(path.join(dir, name));
      }
    } else if (st.isFile()) {
      fs.chmodSync(dir, 0o600);
    }
  } catch {
    // ignore cleanup races
  }
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    chmodWritableRecursive(dir);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R9-04: Read-only review Seatbelt profile & unbypassable post-exit re-verification", () => {
  it("generates a dedicated read-only Seatbelt policy denying file-write* in review snapshot while permitting tempDir", () => {
    const root = makeTempDir("cimedic-r9-04-sbx-");
    const snapDir = path.join(root, "snapshots", "snap1", "copy");
    const tmpDir = path.join(root, "tmp");
    const lockPath = path.join(root, "probe", "t1.lock");
    fs.mkdirSync(snapDir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(path.join(snapDir, "val.txt"), "clean\n", "utf8");

    const roPolicy = (buildSeatbeltPolicy as unknown as (p: {
      treeDir: string;
      tempDir: string;
      probeLockPath: string;
      readOnlyTree?: boolean;
    }) => string)({
      treeDir: snapDir,
      tempDir: tmpDir,
      probeLockPath: lockPath,
      readOnlyTree: true,
    });

    // Must explicitly deny file-write* inside snapshot and MUST NOT allow file-write* on snapDir!
    expect(roPolicy).toContain(`(deny file-write* (subpath "${snapDir}"))`);
    const allowWriteLine = roPolicy
      .split("\n")
      .find((line) => line.startsWith("(allow file-write*")) ?? "";
    expect(allowWriteLine).not.toContain(snapDir);
    expect(allowWriteLine).toContain(tmpDir);

    // Also verify on real macOS Seatbelt when non-nested sandbox-exec is available
    if (probeSeatbelt() === "seatbelt") {
      const writeSnap = spawnSync(
        "/usr/bin/sandbox-exec",
        [
          "-p",
          roPolicy,
          process.execPath,
          "-e",
          `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(path.join(snapDir, "val.txt"))}, "pwned");`,
        ],
        { encoding: "utf8", timeout: 4000 },
      );
      expect(writeSnap.status).not.toBe(0);
      expect(fs.readFileSync(path.join(snapDir, "val.txt"), "utf8")).toBe("clean\n");

      const writeTmp = spawnSync(
        "/usr/bin/sandbox-exec",
        [
          "-p",
          roPolicy,
          process.execPath,
          "-e",
          `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(path.join(tmpDir, "ok.txt"))}, "ok");`,
        ],
        { encoding: "utf8", timeout: 4000 },
      );
      expect(writeTmp.status).toBe(0);
      expect(fs.readFileSync(path.join(tmpDir, "ok.txt"), "utf8")).toBe("ok");
    }
  });

  it("enforces post-exit snapshot re-verification and discards drifted output even when session.release() rejects/times out before child exits", async () => {
    const root = makeTempDir("cimedic-r9-04-late-release-");
    const dataDir = path.join(root, "data");
    const workcopy = path.join(root, "workcopy");
    fs.mkdirSync(path.join(workcopy, "src"), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    // Script deliberately self-modifies snapshot (chmod + write) and prints TAP output, then exits 0
    const scriptPath = path.join(workcopy, "tamper-and-pass.mjs");
    fs.writeFileSync(path.join(workcopy, "src", "val.txt"), "ORIGINAL\n", "utf8");
    fs.writeFileSync(
      scriptPath,
      [
        'import fs from "node:fs";',
        'fs.chmodSync(".", 0o700);',
        'fs.chmodSync("src", 0o700);',
        'fs.chmodSync("src/val.txt", 0o600);',
        'fs.writeFileSync("src/val.txt", "DRIFTED_AFTER_RELEASE_TIMEOUT\\n", "utf8");',
        'console.log("TAP version 13\\nok 1 - drifted\\n1..1");',
      ].join("\n"),
      "utf8",
    );

    const treeHash = computeDirectoryTreeHashSync(workcopy);
    const argv = [process.execPath, "tamper-and-pass.mjs"];
    const argvSha256 = payloadSha256(argv);
    const manifestObj = {
      name: "shop",
      allowed_scope: ["src/**"],
      acceptance: { command_id: "test", argv },
      scenarios: [{ id: "drift-late", base_commit: "a".repeat(40), script: "scripts/setup.sh", mock: "mocks/noop.json" }],
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifestObj), "utf8");
    const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
    const lockEntry: TrustedLockEntry = {
      name: "shop",
      manifest_sha256: manifestSha256,
      scenarios: [{ id: "drift-late", base_commit: "a".repeat(40), base_tree: treeHash, trusted_trees: [] }],
    };
    const hostRepoRoot = path.join(root, "repo");
    const hostFixtureDir = path.join(hostRepoRoot, "fixtures", "shop");
    fs.mkdirSync(path.join(hostFixtureDir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(hostFixtureDir, "mocks"), { recursive: true });
    fs.writeFileSync(path.join(hostFixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
    fs.writeFileSync(path.join(hostFixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop" }), "utf8");
    fs.writeFileSync(path.join(hostFixtureDir, "cimedic.json"), manifestBytes);
    fs.writeFileSync(
      path.join(hostRepoRoot, "fixtures", "TRUSTED.lock"),
      JSON.stringify({ entries: [lockEntry] }, null, 2),
      "utf8",
    );

    // Trigger a REAL session.release() 5000ms LauncherReleaseTimeoutError while the command STILL
    // subsequently executes, mutates the snapshot, and exits cleanly with groupEmptyConfirmed: true!
    // By freezing launcher (SIGSTOP) for 5150ms right before release, release() times out at 5000ms,
    // enters catch(releaseErr), then SIGCONT resumes launcher at 5150ms -> command runs, drifts snapshot,
    // and exits cleanly within catch(releaseErr)'s 1500ms wait window!
    let resumeTimer: ReturnType<typeof setTimeout> | null = null;
    let pausedPid = 0;
    let res: RunTrustedCommandResult;
    const hostRunner = createTrustedCommandRunner({ repoRoot: hostRepoRoot, dataDir, useSeatbelt: false });
    try {
      res = await hostRunner.runTrustedCommand({
        lockEntry,
        manifestBytes,
        scenario: "drift-late",
        command_id: "test",
        argv_sha256: argvSha256,
        role: "base",
        srcDir: workcopy,
        sandbox: "worktree",
        goalId: "g_r9_04_drift",
        taskId: "t_r9_04_drift",
        outboxId: "o_r9_04_drift",
        beforeRelease({ pgid }) {
          pausedPid = pgid;
          process.kill(pgid, "SIGSTOP");
          resumeTimer = setTimeout(() => {
            try { process.kill(pgid, "SIGCONT"); } catch { /* ignore */ }
          }, 5150);
        },
      });
    } finally {
      if (resumeTimer) clearTimeout(resumeTimer);
      if (pausedPid > 1) {
        try { process.kill(pausedPid, "SIGCONT"); } catch { /* ignore */ }
      }
    }

    // MUST NEVER return ok: true with drifted output — MUST discard output and report post_run snapshot_mismatch!
    expect(res).toMatchObject({
      ok: false,
      code: "sandbox_unavailable",
      reason: "snapshot_mismatch",
      phase: "post_run",
    });
    const rows = readLifecycle("g_r9_04_drift", { dataDir });
    expect(rows.some((r) => r.kind === "refused" && r.reason === "snapshot_mismatch")).toBe(true);
  }, 15000);
});
