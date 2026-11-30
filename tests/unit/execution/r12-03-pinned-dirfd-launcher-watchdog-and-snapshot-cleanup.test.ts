// R12-03 (Auditor 1 C4; Auditor 2 #3 / C6-INT-03, C6-TR-09c, C6-TR-12, C6-SBX-02, D-1, D-2, D-6, D-8, D-10, R44b):
// 1. launcher.js persistence (fsyncFileAndDir, appendLifecycle, sendSignalToGroupB, safeAppendLifecycleAsync)
//    uses kernel-pinned parent dirfd + relative "./<leaf>" syscalls via shared pinned-fs.mjs so a parent-directory
//    symlink swap immediately before open/rename NEVER creates or mutates any file outside trustedRoot.
// 2. watchdog.mjs opens lifecyclePath and descendantsPath strictly through pinned ancestor dirfds relative to
//    trustedRoot (never blind absolute-path openSync), rejecting symlinked/swapped lifecycle parent directories.
// 3. Snapshot and temp directory cleanup uses pinned dirfd + fchmodSync (NEVER path-based chmodSync), refuses
//    fchmodSync on hardlinks (nlink > 1) and symlinks, and skips chmod when post-run snapshot verification fails.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeDirectoryTreeHashSync,
  createTrustedCommandRunner,
  type TrustedLockEntry,
} from "../../../src/execution/index.js";
import { createDefaultSystemOps } from "../../../src/execution/adapters/process/process-control.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];
const pidsToKill: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function forceCleanupDir(dir: string): void {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) {
      fs.unlinkSync(dir);
      return;
    }
    if (st.isDirectory()) {
      fs.chmodSync(dir, 0o700);
      for (const name of fs.readdirSync(dir)) {
        forceCleanupDir(path.join(dir, name));
      }
    } else if (st.isFile()) {
      fs.chmodSync(dir, 0o600);
    }
  } catch {
    // ignore cleanup races
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const pid of pidsToKill.splice(0)) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    forceCleanupDir(dir);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup races
    }
  }
});

describe("R12-03: Kernel-pinned dirfd persistence in launcher.js & watchdog.mjs and hardlink/swap-safe snapshot cleanup", () => {
  it("pins parent dirfd + relative ./<leaf> syscalls in shared pinned-fs.mjs used by launcher.js so parent symlink swap right before openSync/renameSync never touches outside files (A1 C4, A2 #3)", async () => {
    const launcherSrc = fs.readFileSync(path.resolve("src/execution/launcher.js"), "utf8");
    expect(launcherSrc).toContain("./pinned-fs.mjs");
    expect(launcherSrc).not.toContain("fs.renameSync(tmpPath, safeTarget)");
    expect(launcherSrc).not.toContain("fs.openSync(fullPath, openFlags");

    // Load shared pinned-fs.mjs and test real TOCTOU parent-directory symlink swaps right before openSync & renameSync!
    const pinnedFsPath = path.resolve("src/execution/pinned-fs.mjs");
    expect(fs.existsSync(pinnedFsPath)).toBe(true);
    const pinnedFs = (await import(pinnedFsPath)) as {
      atomicPinnedWriteFile: (trustedRoot: string, filePath: string, content: string, mode?: number) => void;
      safeAppendPinnedFile: (trustedRoot: string, filePath: string, line: string, opts?: { fsync?: boolean }) => void;
    };

    // Subcase A: Swap metaDir to symlink -> outsideDir IMMEDIATELY before final renameSync in atomicPinnedWriteFile!
    {
      const root = makeTempDir("cimedic-r12-03-swap-rename-");
      const dataDir = path.join(root, "data");
      const metaDir = path.join(dataDir, "workspaces", "t1", ".cimedic", "o1");
      const movedMetaDir = path.join(root, "moved-meta");
      const outsideDir = path.join(root, "outside");
      fs.mkdirSync(metaDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      const outsideTarget = path.join(outsideDir, "worker.pid");
      fs.writeFileSync(outsideTarget, "ORIGINAL_OUTSIDE_PID\n", { mode: 0o600 });

      const origRenameSync = fs.renameSync;
      let swapped = false;
      vi.spyOn(fs, "renameSync").mockImplementation((oldP, newP) => {
        if (!swapped && String(newP).includes("worker.pid")) {
          swapped = true;
          origRenameSync(metaDir, movedMetaDir);
          fs.symlinkSync(outsideDir, metaDir);
        }
        return origRenameSync(oldP, newP);
      });

      try {
        pinnedFs.atomicPinnedWriteFile(dataDir, path.join(metaDir, "worker.pid"), '{"pgid_B":999}\n', 0o600);
      } catch {
        // Rejecting the swap is also safe
      }
      expect(swapped).toBe(true);
      // External victim file MUST remain 100% untouched!
      expect(fs.readFileSync(outsideTarget, "utf8")).toBe("ORIGINAL_OUTSIDE_PID\n");
    }

    // Subcase B: Swap lifecycle dir to symlink -> outsideDir IMMEDIATELY before final openSync in safeAppendPinnedFile!
    {
      const root = makeTempDir("cimedic-r12-03-swap-append-");
      const dataDir = path.join(root, "data");
      const lifecycleDir = path.join(dataDir, "lifecycle");
      const movedLifecycle = path.join(root, "moved-lifecycle");
      const outsideDir = path.join(root, "outside");
      fs.mkdirSync(lifecycleDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      const outsideLog = path.join(outsideDir, "g_victim.jsonl");
      fs.writeFileSync(outsideLog, "ORIGINAL_OUTSIDE_LOG\n", { mode: 0o600 });

      const origOpenSync = fs.openSync;
      const origRenameSync = fs.renameSync;
      let swapped = false;
      vi.spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
        if (!swapped && String(p).includes("g_victim.jsonl")) {
          swapped = true;
          origRenameSync(lifecycleDir, movedLifecycle);
          fs.symlinkSync(outsideDir, lifecycleDir);
        }
        return origOpenSync(p, flags, mode);
      });

      try {
        pinnedFs.safeAppendPinnedFile(dataDir, path.join(lifecycleDir, "g_victim.jsonl"), '{"kind":"signal"}\n', { fsync: true });
      } catch {
        // Rejecting the swap is also safe
      }
      expect(swapped).toBe(true);
      expect(fs.readFileSync(outsideLog, "utf8")).toBe("ORIGINAL_OUTSIDE_LOG\n");
    }
  }, 15_000);

  it("refuses to write outside trustedRoot in watchdog.mjs when lifecycle parent directory is symlinked to an outside directory (A1 C4, A2 #3)", async () => {
    const watchdogSrc = fs.readFileSync(path.resolve("src/execution/watchdog.mjs"), "utf8");
    expect(watchdogSrc).toContain("./pinned-fs.mjs");

    const root = makeTempDir("cimedic-r12-03-wd-");
    const dataDir = path.join(root, "data");
    const outsideDir = path.join(root, "outside");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideLog = path.join(outsideDir, "g_wd_victim.jsonl");
    fs.writeFileSync(outsideLog, "ORIGINAL_WD_OUTSIDE\n", { mode: 0o600 });

    // Replace <dataDir>/lifecycle with a symlink pointing outside dataDir!
    const symlinkedLifecycle = path.join(dataDir, "lifecycle");
    fs.symlinkSync(outsideDir, symlinkedLifecycle);

    const outboxId = "o_r12_03_wd_symlink";
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, CIMEDIC_OUTBOX_ID: outboxId },
    });
    const childPgid = child.pid!;
    pidsToKill.push(childPgid);
    await new Promise((r) => setTimeout(r, 80));

    const ops = createDefaultSystemOps();
    const startTok = (await ops.readProcStartTime?.(childPgid)) ?? "";
    expect(startTok.length).toBeGreaterThan(0);

    const wdPath = path.resolve("src/execution/watchdog.mjs");
    const rowTemplate = JSON.stringify({
      kind: "signal",
      role: "worker",
      goal_id: "g_wd_victim",
      task_id: "t1",
      outbox_id: outboxId,
      pgid: childPgid,
      signal: "SIGKILL",
      source: "supervisor",
    });

    const res = spawnSync(
      process.execPath,
      [
        wdPath,
        String(Date.now() / 1000),
        String(childPgid),
        outboxId,
        startTok,
        path.join(symlinkedLifecycle, "g_wd_victim.jsonl"),
        rowTemplate,
        "0",
        String(process.pid),
        "",
        "0",
        "",
        dataDir,
      ],
      { encoding: "utf8", timeout: 5000 },
    );
    expect(res.status).toBe(0);
    // Watchdog MUST NOT have followed the symlinked lifecycle parent directory to mutate outsideLog!
    expect(fs.readFileSync(outsideLog, "utf8")).toBe("ORIGINAL_WD_OUTSIDE\n");
  }, 15_000);

  it("uses pinned dirfd + fchmodSync for snapshot/temp cleanup, refuses fchmodSync on hardlinks (nlink > 1) and parent swaps, and skips chmod when post-run verification fails (A1 C4, A2 #3)", async () => {
    const trustedSrc = fs.readFileSync(path.resolve("src/execution/adapters/trusted-command-held.ts"), "utf8");
    expect(trustedSrc).not.toContain("fs.chmodSync(target, 0o600)");
    expect(trustedSrc).not.toContain("fs.chmodSync(target, 0o700)");

    // Subcase A: Direct safeChmodAndRemoveTreeWithin test with hardlink (nlink=2, mode 0o400) + parent symlink swap!
    const safeFsMod = (await import("../../../src/execution/adapters/fs/safe-fs.js")) as unknown as {
      safeChmodAndRemoveTreeWithin?: (trustedRoot: string, targetDir: string, opts?: { allowChmod?: boolean }) => void;
    };
    expect(typeof safeFsMod.safeChmodAndRemoveTreeWithin).toBe("function");

    {
      const root = makeTempDir("cimedic-r12-03-clean-");
      const dataDir = path.join(root, "data");
      const snapRoot = path.join(dataDir, "snapshots");
      const snapSlot = path.join(snapRoot, "cimedic-snap-hl");
      const snapCopy = path.join(snapSlot, "copy");
      const outsideDir = path.join(root, "outside");
      fs.mkdirSync(snapCopy, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const outsideHardlinkTarget = path.join(outsideDir, "victim-ro.txt");
      fs.writeFileSync(outsideHardlinkTarget, "SECRET_RO_CONTENT\n", { mode: 0o600 });
      fs.chmodSync(outsideHardlinkTarget, 0o400);
      fs.linkSync(outsideHardlinkTarget, path.join(snapCopy, "hardlinked.txt"));

      const outsideSymlinkTarget = path.join(outsideDir, "victim-sym.txt");
      fs.writeFileSync(outsideSymlinkTarget, "SYMLINK_RO_CONTENT\n", { mode: 0o600 });
      fs.chmodSync(outsideSymlinkTarget, 0o400);
      fs.symlinkSync(outsideSymlinkTarget, path.join(snapCopy, "symlinked.txt"));

      fs.writeFileSync(path.join(snapCopy, "normal.txt"), "normal\n", { mode: 0o400 });
      fs.chmodSync(snapCopy, 0o500);

      safeFsMod.safeChmodAndRemoveTreeWithin!(dataDir, snapSlot, { allowChmod: true });

      // Snapshot slot was cleanly removed, while BOTH external hardlinked & symlinked files kept exact 0o400 mode and content!
      expect(fs.existsSync(snapSlot)).toBe(false);
      expect(fs.statSync(outsideHardlinkTarget).mode & 0o777).toBe(0o400);
      expect(fs.readFileSync(outsideHardlinkTarget, "utf8")).toBe("SECRET_RO_CONTENT\n");
      expect(fs.statSync(outsideSymlinkTarget).mode & 0o777).toBe(0o400);
      expect(fs.readFileSync(outsideSymlinkTarget, "utf8")).toBe("SYMLINK_RO_CONTENT\n");
    }

    // Subcase B: Parent directory symlink swap right before unlinkSync inside safeChmodAndRemoveTreeWithin!
    {
      const root = makeTempDir("cimedic-r12-03-clean-swap-");
      const dataDir = path.join(root, "data");
      const snapSlot = path.join(dataDir, "snapshots", "cimedic-snap-swap");
      const subDir = path.join(snapSlot, "sub");
      const movedSub = path.join(root, "moved-sub");
      const outsideDir = path.join(root, "outside");
      fs.mkdirSync(subDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(subDir, "victim.txt"), "INSIDE\n", { mode: 0o400 });
      const outsideVictim = path.join(outsideDir, "victim.txt");
      fs.writeFileSync(outsideVictim, "OUTSIDE_INTACT\n", { mode: 0o600 });
      fs.chmodSync(outsideVictim, 0o400);

      const origUnlinkSync = fs.unlinkSync;
      const origRenameSync = fs.renameSync;
      let swapped = false;
      vi.spyOn(fs, "unlinkSync").mockImplementation((p) => {
        if (!swapped && String(p).includes("victim.txt")) {
          swapped = true;
          origRenameSync(subDir, movedSub);
          fs.symlinkSync(outsideDir, subDir);
        }
        return origUnlinkSync(p);
      });

      try {
        safeFsMod.safeChmodAndRemoveTreeWithin!(dataDir, snapSlot, { allowChmod: true });
      } catch {
        // Refusing swap is safe
      }
      expect(swapped).toBe(true);
      expect(fs.existsSync(outsideVictim)).toBe(true);
      expect(fs.statSync(outsideVictim).mode & 0o777).toBe(0o400);
      expect(fs.readFileSync(outsideVictim, "utf8")).toBe("OUTSIDE_INTACT\n");
    }

    // Subcase C: End-to-end post-run snapshot tamper planting a hardlink to an external 0o400 file:
    //            post-run verification fails (snapshot_mismatch) AND cleanup MUST skip chmod and NEVER change external mode!
    {
      const root = makeTempDir("cimedic-r12-03-e2e-");
      const dataDir = path.join(root, "data");
      const workcopy = path.join(root, "workcopy");
      const outsideDir = path.join(root, "outside");
      fs.mkdirSync(path.join(workcopy, "src"), { recursive: true });
      fs.mkdirSync(dataDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const externalRo = path.join(outsideDir, "external-ro.txt");
      fs.writeFileSync(externalRo, "DO_NOT_CHMOD\n", { mode: 0o600 });
      fs.chmodSync(externalRo, 0o400);

      fs.writeFileSync(path.join(workcopy, "src", "val.txt"), "v1\n", "utf8");
      fs.writeFileSync(
        path.join(workcopy, "run.mjs"),
        "await new Promise((r) => setTimeout(r, 120)); console.log('DONE');\n",
        "utf8",
      );
      const treeHash = computeDirectoryTreeHashSync(workcopy);
      const argv = [process.execPath, "run.mjs"];
      const repoRoot = path.join(root, "repo");
      const fixtureDir = path.join(repoRoot, "fixtures", "shop");
      fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
      fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });
      fs.mkdirSync(path.join(fixtureDir, "patches"), { recursive: true });
      fs.writeFileSync(path.join(fixtureDir, "patches", "noop.patch"), "", "utf8");
      fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
      fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop", patch: "patches/noop.patch" }), "utf8");
      const manifestBytes = Buffer.from(
        JSON.stringify({
          name: "shop",
          allowed_scope: ["src/**"],
          acceptance: { command_id: "test", argv },
          scenarios: [{ id: "s1", base_commit: "a".repeat(40), script: "scripts/setup.sh", mock: "mocks/noop.json" }],
        }),
        "utf8",
      );
      const lockEntry: TrustedLockEntry = {
        name: "shop",
        manifest_sha256: createHash("sha256").update(manifestBytes).digest("hex"),
        scenarios: [{ id: "s1", base_commit: "a".repeat(40), base_tree: treeHash, trusted_trees: [treeHash] }],
      };
      fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);
      fs.writeFileSync(
        path.join(repoRoot, "fixtures", "TRUSTED.lock"),
        JSON.stringify({ entries: [lockEntry] }),
        "utf8",
      );

      let observedSnapshotDir = "";
      const runner = createTrustedCommandRunner({ dataDir, repoRoot, useSeatbelt: false });
      const res = await runner.runTrustedCommand({
        lockEntry,
        manifestBytes,
        scenario: "s1",
        command_id: "test",
        argv_sha256: payloadSha256(argv),
        role: "base",
        srcDir: workcopy,
        sandbox: "worktree",
        goalId: "g_r12_03_e2e",
        taskId: "t_r12_03_e2e",
        outboxId: "o_r12_03_e2e",
        afterStarted({ snapshotDir }) {
          observedSnapshotDir = snapshotDir;
          fs.chmodSync(snapshotDir, 0o700);
          fs.linkSync(externalRo, path.join(snapshotDir, "planted-hardlink.txt"));
        },
      });
      expect(observedSnapshotDir.length).toBeGreaterThan(0);
      expect(res).toMatchObject({
        ok: false,
        code: "sandbox_unavailable",
        reason: "snapshot_mismatch",
        phase: "post_run",
      });
      // External 0o400 file MUST keep 0o400 mode and exact content!
      expect(fs.statSync(externalRo).mode & 0o777).toBe(0o400);
      expect(fs.readFileSync(externalRo, "utf8")).toBe("DO_NOT_CHMOD\n");
    }
  }, 15_000);
});
