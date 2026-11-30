// R27-03 Canon TDD (A1 #3, #4 + A2 #4): publishUtf8ViaPinnedCwd MUST
//  1. preserve the hardlink rollback backup on a DOUBLE fault (parent fsync failure AND backup
//     restoration rename failure) — the backup is the sole remaining link to the prior output — and
//     report its recoverable path;
//  2. keep the first-time post-linkSync staging unlink INSIDE the rollback boundary so its failure
//     removes the newly created output link (0 residue);
//  3. eliminate the mkdirSync -> first-identity-capture TOCTOU: a same-UID sibling directory swapped
//     in BEFORE any identity capture is refused with 0 bystander chmod/entry mutations.
import {
  chmodSync,
  existsSync,
  lstatSync,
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
  failStageUnlink: false,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actualFs = await importOriginal<typeof import("node:fs")>();
  return {
    ...actualFs,
    fsyncSync: ((fd: number, ...rest: unknown[]) => {
      if (mockState.active && mockState.failParentFsync) {
        mockState.failParentFsync = false;
        throw new Error("injected parent fsync failure");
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
    unlinkSync: ((p: Parameters<typeof actualFs.unlinkSync>[0]) => {
      if (mockState.active && mockState.failStageUnlink && String(p).endsWith("/payload")) {
        mockState.failStageUnlink = false;
        throw new Error("injected staging payload unlink failure");
      }
      return actualFs.unlinkSync(p);
    }) as typeof actualFs.unlinkSync,
  };
});

import { publishUtf8ViaPinnedCwd } from "../../../src/intake/application/pinned-cwd-publish.js";

afterEach(() => {
  mockState.active = false;
  mockState.failParentFsync = false;
  mockState.failBackupRestore = false;
  mockState.failStageUnlink = false;
});

describe("R27-03 double-fault backup preservation and staging mkdir TOCTOU elimination", () => {
  it("A1 #3 / A2 #4: parent fsync failure AND backup rename failure preserves the backup (sole old-inode link) and reports its recoverable path", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r27-03-dblfault-"));
    const out = join(parent, "out.json");
    const originalBytes = '{"original":"double-fault"}';
    writeFileSync(out, originalBytes, { mode: 0o600 });
    const origSt = lstatSync(out);
    mockState.active = true;
    try {
      expect(() =>
        publishUtf8ViaPinnedCwd(parent, out, ".staging-dbl", '{"replacement":1}', 0o600, {
          beforeParentFsyncForTest: () => {
            mockState.failParentFsync = true;
            mockState.failBackupRestore = true;
          },
        }),
      ).toThrow(/recoverable backup/);
      // The backup MUST survive as the sole remaining link to the prior output inode & bytes.
      // R28-05: staging is an unpredictable mkdtempSync leaf, so discover the actual backup name.
      const backupName = readdirSync(parent).find((n) => n.endsWith(".rollback"));
      expect(backupName, "double fault MUST preserve the rollback backup").toBeTruthy();
      const backupPath = join(parent, backupName!);
      expect(existsSync(backupPath), "double fault MUST preserve the rollback backup").toBe(true);
      const bSt = lstatSync(backupPath);
      expect(bSt.dev).toBe(origSt.dev);
      expect(bSt.ino).toBe(origSt.ino);
      expect(readFileSync(backupPath, "utf8")).toBe(originalBytes);
    } finally {
      mockState.active = false;
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("A1 #3: first-time publish staging unlink failure after linkSync rolls back the new output link (0 residue)", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r27-03-unlink-"));
    const out = join(parent, "out.json");
    mockState.active = true;
    mockState.failStageUnlink = true;
    try {
      expect(() =>
        publishUtf8ViaPinnedCwd(parent, out, ".staging-unlink", '{"v":1}', 0o600),
      ).toThrow();
      expect(existsSync(out), "failed first publish MUST NOT leave the newly linked output").toBe(false);
      expect(readdirSync(parent).filter((n) => n !== ".DS_Store" && !n.startsWith(".publish-lock-")), "0 residue after rollback").toEqual([]);
    } finally {
      mockState.active = false;
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("A1 #4: sibling directory swapped in BEFORE first identity capture is refused with 0 bystander chmod/entry mutations", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r27-03-earlyswap-"));
    const bystander = mkdtempSync(join(tmpdir(), "cimedic-r27-03-earlyswap-bys-"));
    chmodSync(bystander, 0o755);
    const out = join(parent, "out.json");
    const tmpLeaf = ".staging-earlyswap";
    const bystanderIno = lstatSync(bystander).ino;
    const bystanderMode = lstatSync(bystander).mode;
    // R28-05: staging is an unpredictable mkdtempSync leaf; the hook receives its actual name.
    let capturedStage = "";
    const afterStageMkdirForTest = (stageLeaf: string): void => {
      capturedStage = stageLeaf;
      // Adversary swaps the freshly created staging dir aside and plants a pre-existing sibling
      // BEFORE the publisher opens the stage fd (birth-inode verification still catches it).
      renameSync(join(parent, stageLeaf), join(parent, `${stageLeaf}-moved`));
      renameSync(bystander, join(parent, stageLeaf));
    };
    try {
      expect(() =>
        publishUtf8ViaPinnedCwd(parent, out, tmpLeaf, '{"v":1}', 0o600, { afterStageMkdirForTest }),
      ).toThrow();
      // The swapped sibling MUST NOT be chmod'd, removed, or written into.
      const swapped = lstatSync(join(parent, capturedStage));
      expect(swapped.ino).toBe(bystanderIno);
      expect(swapped.mode).toBe(bystanderMode);
      expect(readdirSync(join(parent, capturedStage))).toEqual([]);
      // The created staging dir (moved aside) is left intact; no output was published.
      expect(lstatSync(join(parent, `${capturedStage}-moved`)).isDirectory()).toBe(true);
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
