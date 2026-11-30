// R28-05 Canon TDD (A1 #4, #5 + A2 #5):
//  1. the private staging dir is created with mkdtempSync (unpredictable unique name) and verified by
//     its BIRTH (dev, ino) — never inferred from the parent nlink delta or a coarse 1s ctime — so a
//     same-parent bystander swapped in before identity capture is refused with 0 chmod/entry mutations;
//  2. rollback never unlinks/overwrites a target swapped in by a CONCURRENT publish (ownership check);
//  3. trigger.ts surfaces the recoverable backup path on a double fault instead of flattening it.
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const mockState = vi.hoisted(() => ({
  active: false,
  failParentFsync: false,
  failBackupRestore: false,
  fsyncCalls: 0,
  failOnFsyncCall: 0,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actualFs = await importOriginal<typeof import("node:fs")>();
  return {
    ...actualFs,
    fsyncSync: ((fd: number, ...rest: unknown[]) => {
      if (mockState.active) {
        mockState.fsyncCalls += 1;
        if (mockState.failParentFsync || (mockState.failOnFsyncCall > 0 && mockState.fsyncCalls === mockState.failOnFsyncCall)) {
          mockState.failParentFsync = false;
          throw new Error("injected parent fsync failure");
        }
      }
      return actualFs.fsyncSync(fd, ...(rest as []));
    }) as typeof actualFs.fsyncSync,
    renameSync: ((src: Parameters<typeof actualFs.renameSync>[0], dst: Parameters<typeof actualFs.renameSync>[1]) => {
      if (mockState.active && mockState.failBackupRestore && String(src).endsWith(".rollback")) {
        mockState.failBackupRestore = false;
        throw new Error("injected backup restoration rename failure");
      }
      return actualFs.renameSync(src, dst);
    }) as typeof actualFs.renameSync,
  };
});

import { publishUtf8ViaPinnedCwd } from "../../../src/intake/application/pinned-cwd-publish.js";
import { writeAtomicExclusive0600 } from "../../../src/intake/adapters/local-ci/trigger.js";

afterEach(() => {
  mockState.active = false;
  mockState.failParentFsync = false;
  mockState.failBackupRestore = false;
  mockState.fsyncCalls = 0;
  mockState.failOnFsyncCall = 0;
});

describe("R28-05 verified private staging, ownership-checked rollback, recoverable path surfacing", () => {
  it("A1 #4 / A2 #5: a same-parent bystander swapped in before identity capture is refused with 0 chmod/entry mutations (birth-inode, not nlink/ctime)", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r28-05-birth-"));
    // A pre-existing empty directory in the SAME parent (swapping it in does NOT change the parent's
    // subdirectory link count — the exact case the old nlink/ctime inference could mistake for staging).
    const bystander = join(parent, "bystander-existing");
    mkdirSync(bystander, { mode: 0o755 });
    const bystanderIno = lstatSync(bystander).ino;
    const bystanderMode = lstatSync(bystander).mode;
    const out = join(parent, "out.json");
    const tmpLeaf = ".staging-birth";
    // Discover the actual staging leaf (predictable on the old mkdirSync path, mkdtempSync-random on
    // the fixed path) and swap a pre-existing sibling into its place BEFORE any identity capture.
    const afterStageMkdirForTest = (): void => {
      const stageName = readdirSync(parent).find((n) => n.startsWith(tmpLeaf));
      if (!stageName) throw new Error("staging dir not found");
      renameSync(join(parent, stageName), join(parent, `${stageName}-moved`));
      renameSync(bystander, join(parent, stageName));
    };
    try {
      expect(() =>
        publishUtf8ViaPinnedCwd(parent, out, tmpLeaf, '{"v":1}', 0o600, { afterStageMkdirForTest }),
      ).toThrow();
      const stageName = readdirSync(parent).find((n) => n.startsWith(tmpLeaf) && !n.endsWith("-moved"))!;
      const swapped = lstatSync(join(parent, stageName));
      expect(swapped.ino, "bystander inode untouched").toBe(bystanderIno);
      expect(swapped.mode, "bystander must NOT be chmod'd by the publisher").toBe(bystanderMode);
      expect(readdirSync(join(parent, stageName)), "bystander contents untouched").toEqual([]);
      expect(existsSync(out), "no output published").toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("A1 #5 / A2 #5: rollback never overwrites a target swapped in by a concurrent publish (backup preserved, foreign target untouched)", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r28-05-concurrent-"));
    const out = join(parent, "out.json");
    const originalBytes = '{"original":"concurrent"}';
    writeFileSync(out, originalBytes, { mode: 0o600 });
    const origSt = lstatSync(out);
    const foreignBytes = '{"foreign":"concurrent-publish"}';
    mockState.active = true;
    try {
      expect(() =>
        publishUtf8ViaPinnedCwd(parent, out, ".staging-conc", '{"replacement":1}', 0o600, {
          beforeParentFsyncForTest: () => {
            // A concurrent publish swaps its own target into outLeaf, then our parent fsync fails.
            renameSync(out, join(parent, "out-original-aside"));
            writeFileSync(out, foreignBytes, { mode: 0o600 });
            mockState.failParentFsync = true;
          },
        }),
      ).toThrow(/recoverable backup/);
      // The concurrent publish's target MUST survive untouched; our backup is preserved as the sole
      // remaining link to the prior output inode & bytes.
      expect(readFileSync(out, "utf8"), "concurrent target must not be overwritten").toBe(foreignBytes);
      const backupName = readdirSync(parent).find((n) => n.endsWith(".rollback"));
      expect(backupName, "rollback backup preserved").toBeTruthy();
      const bSt = lstatSync(join(parent, backupName!));
      expect(bSt.ino).toBe(origSt.ino);
      expect(readFileSync(join(parent, backupName!), "utf8")).toBe(originalBytes);
    } finally {
      mockState.active = false;
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("A1 #5 / A2 #5: trigger.ts surfaces the recoverable backup path on a double fault (not a generic flattened error)", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r28-05-trigger-"));
    const out = join(parent, "out.json");
    const originalBytes = '{"original":"trigger-double-fault"}';
    writeFileSync(out, originalBytes, { mode: 0o600 });
    mockState.active = true;
    // The publish fsyncs payload (1), staging (2), then parent (3); fail the parent fsync AND the
    // backup restoration rename to force the double fault through the real trigger --out writer.
    mockState.failOnFsyncCall = 3;
    mockState.failBackupRestore = true;
    try {
      const res = writeAtomicExclusive0600(out, '{"replacement":1}');
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error, "trigger must surface the recoverable backup path").toMatch(/recoverable backup/);
        expect(res.error).toContain(parent);
      }
      const backupName = readdirSync(parent).find((n) => n.endsWith(".rollback"));
      expect(backupName, "prior output preserved at recoverable backup").toBeTruthy();
      expect(readFileSync(join(parent, backupName!), "utf8")).toBe(originalBytes);
    } finally {
      mockState.active = false;
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
