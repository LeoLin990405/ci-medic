// R22-02 (A1 C3 + A2 #1): dirfd-anchored creation, post-open fstat, ancestor-chain verification,
// and open-dirfd fsync for `.anchor.json` inside a single `withAnchoredDirHandle` transaction.
import {
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as safePathMod from "../../../src/control/adapters/cli/safe-path.js";
import { statVerifiedDirectory } from "../../../src/control/adapters/cli/safe-path.js";
import {
  buildSlotAnchorRecord,
  SLOT_ANCHOR_FILENAME,
  writeSlotAnchorOnce,
} from "../../../src/control/adapters/cli/trap/slots.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

const safePathInternals = safePathMod as unknown as {
  writeFileExclusiveConfined?: (
    rootDir: string,
    relPath: string,
    content: string,
    opts?: {
      mode?: number;
      fsync?: boolean;
      expectedRootDir?: { dev: bigint; ino: bigint };
      expectedParentDir?: { dev: bigint; ino: bigint };
      createMissing?: boolean;
      onBeforeCreate?: () => void;
    },
  ) => { ok: true; absPath: string } | { ok: false; error: string; exists?: boolean };
};

function makeAnchor(itemId: string) {
  return buildSlotAnchorRecord({
    itemId,
    runIndex: 1,
    slotLabel: `${itemId}#1`,
    idemKey: `lci-${"a".repeat(40)}`,
    requestHash: "b".repeat(64),
    startedAt: "2026-11-29T00:00:00.000Z",
    deadlineAt: "2026-11-29T00:05:00.000Z",
    prepareNonce: "c".repeat(32),
  });
}

describe("R22-02 (A1 C3 + A2 #1): dirfd-anchored .anchor.json creation and parent-dir fsync", () => {
  it("refuses ancestor symlink swap between trapRoot and slotDir with 0 writes to external directory", () => {
    const trapDir = tmp("r22-02-ancestor-trap");
    const outsideDir = tmp("r22-02-ancestor-outside");
    const slotDir = join(trapDir, "runs", "item-a", "1");
    mkdirSync(slotDir, { recursive: true });

    const rootSt = statVerifiedDirectory(trapDir);
    const slotSt = statVerifiedDirectory(slotDir);
    expect(rootSt.ok && slotSt.ok).toBe(true);
    if (!rootSt.ok || !slotSt.ok) return;

    // Move `runs/` outside Trap root and replace with symlink — `slotDir` still points to the same
    // leaf `(dev, ino)` so an unanchored check on `slotDir` alone misses the ancestor swap!
    renameSync(join(trapDir, "runs"), join(outsideDir, "runs"));
    symlinkSync(join(outsideDir, "runs"), join(trapDir, "runs"));

    const res = writeSlotAnchorOnce(slotDir, makeAnchor("item-a"), {
      trapRoot: trapDir,
      boundTrapRoot: { dev: rootSt.dev, ino: rootSt.ino },
      boundSlotDir: { dev: slotSt.dev, ino: slotSt.ino },
    });

    expect(res.ok).toBe(false);
    expect(existsSync(join(outsideDir, "runs", "item-a", "1", SLOT_ANCHOR_FILENAME))).toBe(false);
  });

  it("detects mid-write directory swap during file fsync before/after open-dirfd fsync (0 writes to external dir)", () => {
    const trapDir = tmp("r22-02-midwrite-trap");
    const backupDir = tmp("r22-02-midwrite-backup");
    const outsideDir = tmp("r22-02-midwrite-outside");
    const slotDir = join(trapDir, "runs", "item-b", "1");
    mkdirSync(slotDir, { recursive: true });
    mkdirSync(join(outsideDir, "item-b", "1"), { recursive: true });

    const rootSt = statVerifiedDirectory(trapDir);
    const slotSt = statVerifiedDirectory(slotDir);
    expect(rootSt.ok && slotSt.ok).toBe(true);
    if (!rootSt.ok || !slotSt.ok) return;

    const res = writeSlotAnchorOnce(slotDir, makeAnchor("item-b"), {
      trapRoot: trapDir,
      boundTrapRoot: { dev: rootSt.dev, ino: rootSt.ino },
      boundSlotDir: { dev: slotSt.dev, ino: slotSt.ino },
      fsyncFd: (fd) => {
        fsyncSync(fd);
        // Swap `trapDir/runs` to a symlink pointing to `outsideDir` right before parent-dir fsync!
        renameSync(join(trapDir, "runs"), join(backupDir, "runs"));
        symlinkSync(outsideDir, join(trapDir, "runs"));
      },
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toMatch(/chain changed|symlink|mismatch/i);
    }
    expect(readdirSync(join(outsideDir, "item-b", "1"))).toEqual([]);
  });

  it("aborts pre-create slot swap inside writeFileExclusiveConfined with 0 writes to external directory and preserves 0o400 write-once semantics", () => {
    expect(typeof safePathInternals.writeFileExclusiveConfined).toBe("function");
    const writeExclusive = safePathInternals.writeFileExclusiveConfined!;

    const trapDir = tmp("r22-02-precreate-trap");
    const backupDir = tmp("r22-02-precreate-backup");
    const outsideDir = tmp("r22-02-precreate-outside");
    const slotDir = join(trapDir, "runs", "item-c", "1");
    mkdirSync(slotDir, { recursive: true });
    mkdirSync(join(outsideDir, "item-c", "1"), { recursive: true });

    const rootSt = statVerifiedDirectory(trapDir);
    const slotSt = statVerifiedDirectory(slotDir);
    expect(rootSt.ok && slotSt.ok).toBe(true);
    if (!rootSt.ok || !slotSt.ok) return;

    const swapped = writeExclusive(trapDir, "runs/item-c/1/.anchor.json", '{"test":true}\n', {
      mode: 0o400,
      fsync: true,
      expectedRootDir: { dev: rootSt.dev, ino: rootSt.ino },
      expectedParentDir: { dev: slotSt.dev, ino: slotSt.ino },
      createMissing: false,
      onBeforeCreate: () => {
        renameSync(join(trapDir, "runs"), join(backupDir, "runs"));
        symlinkSync(outsideDir, join(trapDir, "runs"));
      },
    });
    expect(swapped.ok).toBe(false);
    expect(readdirSync(join(outsideDir, "item-c", "1"))).toEqual([]);
    expect(existsSync(join(backupDir, "runs", "item-c", "1", SLOT_ANCHOR_FILENAME))).toBe(false);

    // Normal unswapped slot: creates 0o400 write-once .anchor.json and rejects second write preserving bytes & inode
    const cleanTrapDir = tmp("r22-02-clean-trap");
    const cleanSlotDir = join(cleanTrapDir, "runs", "item-d", "1");
    mkdirSync(cleanSlotDir, { recursive: true });
    const cRoot = statVerifiedDirectory(cleanTrapDir);
    const cSlot = statVerifiedDirectory(cleanSlotDir);
    expect(cRoot.ok && cSlot.ok).toBe(true);
    if (!cRoot.ok || !cSlot.ok) return;

    const first = writeSlotAnchorOnce(cleanSlotDir, makeAnchor("item-d"), {
      trapRoot: cleanTrapDir,
      boundTrapRoot: { dev: cRoot.dev, ino: cRoot.ino },
      boundSlotDir: { dev: cSlot.dev, ino: cSlot.ino },
    });
    expect(first.ok).toBe(true);
    const anchorPath = join(cleanSlotDir, SLOT_ANCHOR_FILENAME);
    const st1 = lstatSync(anchorPath, { bigint: true });
    expect(st1.mode & 0o777n).toBe(0o400n);
    const bytes1 = readFileSync(anchorPath, "utf8");

    const second = writeSlotAnchorOnce(cleanSlotDir, makeAnchor("item-d"), {
      trapRoot: cleanTrapDir,
      boundTrapRoot: { dev: cRoot.dev, ino: cRoot.ino },
      boundSlotDir: { dev: cSlot.dev, ino: cSlot.ino },
    });
    expect(second.ok).toBe(false);
    const st2 = lstatSync(anchorPath, { bigint: true });
    expect(st2.ino).toBe(st1.ino);
    expect(readFileSync(anchorPath, "utf8")).toBe(bytes1);
  });
});
