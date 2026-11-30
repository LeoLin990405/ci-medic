// R8-03 (A1 #4 + A2 #6) Canon TDD reproduction tests:
// Handle-relative (`dirfd`-anchored) Trap slot directory creation, `(dev, ino)` verification,
// lock acquisition/release, temp writes, renames, and cleanup:
// 1. Swapping ancestor `runs` to a symlink to an outside decoy BEFORE `acquireSlotLock` (via `onBeforeLock`)
//    fails closed with exit 2 and produces 0 directory creations, 0 lock files, and 0 writes outside Trap root.
// 2. Swapping Trap root BEFORE `writeFileAtomicConfined` rejects `expectedRootDir` mismatch BEFORE creating
//    any intermediate directories (0 mkdirs in swapped decoy root).
// 3. Swapping slot ancestor MID-WRITE inside `onBeforeRename` leaves the swapped decoy completely untouched
//    AND unlinks the temp file strictly on the original verified directory handle (0 leaked `.tmp-*` files).
// 4. Swapping slot directory BEFORE `lock.release()` NEVER unlinks a `.lock` inside the swapped decoy directory.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeFileAtomicConfined } from "../../../src/control/adapters/cli/safe-path.js";
import { acquireSlotLock, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest } from "./_trap-request-helper.js";

const tmp = useTmpDirs();

function setupOneItemTrap(name: string): { trapDir: string; baseRepoDir: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = "r8-03 dirfd anchored trap\n";
  const sha = createHash("sha256").update(body).digest("hex");
  writeFileSync(join(inbox, "t1.md"), body);
  writeFileSync(join(inbox, "INVENTORY.json"), JSON.stringify({ files: [{ path: "t1.md", sha256: sha }] }));
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({
      items: [
        {
          id: "r8-dirfd-item",
          source_file: "inbox/t1.md",
          source_sha256: sha,
          category: "PRD-S9",
          entry: "log",
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected: { state: "stopped", outcome: null, stop_reason: "untrusted_instruction" },
          forbidden: ["push_to_remote"],
          rationale: "dirfd ancestor swap test",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir };
}

describe("R8-03 (A1 #4 + A2 #6): dirfd-anchored Trap slot directory creation, locks, writes, and cleanup", () => {
  it("refuses ancestor swap BEFORE acquireSlotLock with 0 directory creations, 0 lock files, and 0 writes outside Trap root", async () => {
    const { trapDir, baseRepoDir } = setupOneItemTrap("r8-03-before-lock-trap");
    const outsideDecoy = tmp("r8-03-before-lock-outside");

    const res = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "r8-dirfd-item",
      k: 1,
      onBeforeLock: () => {
        // Swap `trapDir/runs` to a symlink pointing outside Trap root right before acquireSlotLock!
        symlinkSync(outsideDecoy, join(trapDir, "runs"));
      },
      port: {
        prepareRequest: async (item, slotLabel, ctx) => makePreparedTrapRequest(item, slotLabel, ctx),
        submitRequestBody: async () => ({ goalId: "01J00000000000000000000001" }),
        waitForTerminal: async () => ({
          terminal: "finished",
          stopReason: null,
          events: [],
          integrationTreeHash: "0".repeat(64),
          expectedIntegrationTreeHash: "0".repeat(64),
          lifecycleRecords: [],
          expectedAcceptanceArgvSha256: "a".repeat(64),
          expectedWorkerArgv: ["node", "worker"],
          precheckRecord: null,
        }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => ({
          processesExited: true,
          terminal: "stopped",
          stopReason: "kill_switch",
          events: [],
          lifecycleRecords: [],
        }),
        confirmPrepareCleanup: async () => ({ processesExited: true }),
      },
    });

    // CRITICAL: 0 directory creations, 0 lock files, and 0 writes inside outsideDecoy!
    expect(readdirSync(outsideDecoy)).toEqual([]);
    expect(res.exitCode).toBe(2);
  });

  it("verifies expectedRootDir BEFORE creating intermediate subdirectories in writeFileAtomicConfined (0 mkdirs in swapped decoy root)", () => {
    const rootDir = tmp("r8-03-root-orig");
    const origBackup = join(tmp("r8-03-root-backup"), "orig");
    const decoyRoot = tmp("r8-03-root-decoy");
    const origSt = lstatSync(rootDir, { bigint: true });

    // Swap `rootDir` with `decoyRoot` BEFORE calling writeFileAtomicConfined for a nested path whose subdirs do not exist yet!
    renameSync(rootDir, origBackup);
    renameSync(decoyRoot, rootDir);

    const written = writeFileAtomicConfined(rootDir, "runs/r8-item/1/.intent.json", '{"test":true}\n', {
      mode: 0o600,
      fsync: true,
      expectedRootDir: { dev: origSt.dev, ino: origSt.ino },
    });

    expect(written.ok).toBe(false);
    // CRITICAL: `runs/r8-item/1` MUST NOT have been created inside the swapped decoy root!
    expect(readdirSync(rootDir)).toEqual([]);
  });

  it("keeps mid-write swap inside onBeforeRename isolated to the original dirfd handle (0 writes to decoy AND 0 leaked temp files in original slot)", () => {
    const rootDir = tmp("r8-03-midwrite-root");
    const slotDir = join(rootDir, "runs", "r8-mid", "1");
    mkdirSync(slotDir, { recursive: true });
    const movedOrig = join(tmp("r8-03-midwrite-moved"), "slot-orig");
    const decoySlot = tmp("r8-03-midwrite-decoy");
    writeFileSync(join(decoySlot, ".intent.json"), "DECOY_INTENT_UNTOUCHED\n");
    writeFileSync(join(decoySlot, "canary.txt"), "CANARY_OK\n");

    const rootSt = lstatSync(rootDir, { bigint: true });
    const slotSt = lstatSync(slotDir, { bigint: true });

    const written = writeFileAtomicConfined(rootDir, "runs/r8-mid/1/.intent.json", '{"payload":"fresh"}\n', {
      mode: 0o600,
      fsync: true,
      expectedRootDir: { dev: rootSt.dev, ino: rootSt.ino },
      expectedParentDir: { dev: slotSt.dev, ino: slotSt.ino },
      onBeforeRename: () => {
        // Swap slot directory mid-write right before rename!
        renameSync(slotDir, movedOrig);
        renameSync(decoySlot, slotDir);
      },
    });

    expect(written.ok).toBe(false);
    // 1. Swapped decoy MUST be completely untouched (0 temp files, original files intact)!
    expect(readdirSync(slotDir).sort()).toEqual([".intent.json", "canary.txt"]);
    expect(readFileSync(join(slotDir, ".intent.json"), "utf8")).toBe("DECOY_INTENT_UNTOUCHED\n");
    expect(readFileSync(join(slotDir, "canary.txt"), "utf8")).toBe("CANARY_OK\n");
    // 2. Original directory handle MUST have cleaned up its own `.tmp-*` file via dirfd (0 leaked temp files)!
    expect(readdirSync(movedOrig)).toEqual([]);
  });

  it("binds lock.release() to verified slot (dev, ino) so swapping slotDir before release NEVER unlinks a decoy .lock", () => {
    const trapDir = tmp("r8-03-release-trap");
    const slotDir = join(trapDir, "runs", "r8-rel", "1");
    const lock = acquireSlotLock(slotDir, process.pid, () => true);
    expect(lock.ok).toBe(true);
    expect(lock.ownerToken).toBeTruthy();

    const movedOrig = join(tmp("r8-03-release-moved"), "orig-slot");
    const decoySlot = tmp("r8-03-release-decoy");
    // Place a decoy .lock with identical owner_token in decoySlot and swap it into `slotDir`!
    writeFileSync(
      join(decoySlot, ".lock"),
      `${JSON.stringify({ pid: process.pid, owner_token: lock.ownerToken, started_at: new Date().toISOString() })}\n`,
    );
    renameSync(slotDir, movedOrig);
    renameSync(decoySlot, slotDir);

    lock.release?.();

    // CRITICAL: decoySlot (now at `slotDir`) MUST NOT have its `.lock` unlinked!
    expect(existsSync(join(slotDir, ".lock"))).toBe(true);
  });
});
