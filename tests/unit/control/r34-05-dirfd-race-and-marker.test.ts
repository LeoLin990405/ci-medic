// R34-05 (A1 #4 + A2 #4): every first install/rollback mutation of a leaf must be a kernel-atomic
// no-clobber / quarantined inode-verified operation. A file swapped in AFTER the caller's check but
// BEFORE the rename/unlink must survive untouched, and a pre-existing backup must never be replaced.
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  dirfdLinkToParent,
  dirfdMoveToBackup,
  dirfdRestoreBackup,
  dirfdUnlinkIfInodeMatches,
} from "../../../src/control/adapters/cli/dirfd-ops.js";

function idOf(path: string): { dev: number; ino: number } {
  const st = lstatSync(path);
  return { dev: st.dev, ino: st.ino };
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "cimedic-r34-05-"));
  const parent = join(root, "parent");
  const stage = join(parent, "stage");
  const foreignDir = join(root, "foreign");
  mkdirSync(parent, { mode: 0o700 });
  mkdirSync(stage, { mode: 0o700 });
  mkdirSync(foreignDir, { mode: 0o700 });
  const foreign = join(foreignDir, "foreign.txt");
  writeFileSync(foreign, "FOREIGN\n", { mode: 0o644 });
  return {
    root,
    parent,
    stage,
    foreign,
    parentId: idOf(parent),
    stageId: idOf(stage),
    foreignId: idOf(foreign),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe("R34-05 no-clobber first install and quarantined rollback", () => {
  it("first install uses a non-overwriting link and preserves a file that appears between check and link", () => {
    const s = setup();
    try {
      writeFileSync(join(s.stage, "trace.jsonl"), "NEW\n", { mode: 0o644 });
      const stagedId = idOf(join(s.stage, "trace.jsonl"));
      process.chdir(s.stage);
      try {
        expect(() =>
          dirfdLinkToParent(s.stageId, s.parentId, "trace.jsonl", "trace.jsonl", stagedId, {
            swapAt: "before-link",
            swapWith: s.foreign,
          }),
        ).toThrow(/EEXIST|exist|identity|mismatch/i);
      } finally {
        process.chdir("/");
      }
      expect(readFileSync(join(s.parent, "trace.jsonl"), "utf8")).toBe("FOREIGN\n");
      expect(idOf(join(s.parent, "trace.jsonl")).ino).toBe(s.foreignId.ino);
      expect(readFileSync(join(s.stage, "trace.jsonl"), "utf8")).toBe("NEW\n");
    } finally {
      s.cleanup();
    }
  }, 20_000);

  it("rollback unlink quarantines the leaf and never deletes a file swapped in between check and unlink", () => {
    const s = setup();
    try {
      writeFileSync(join(s.parent, "trace.md"), "OWNED\n", { mode: 0o644 });
      const ownedId = idOf(join(s.parent, "trace.md"));
      process.chdir(s.parent);
      try {
        expect(() =>
          dirfdUnlinkIfInodeMatches(s.parentId, "trace.md", ownedId, {
            swapAt: "after-check",
            swapWith: s.foreign,
          }),
        ).toThrow(/ESTALE|identity|mismatch|foreign/i);
      } finally {
        process.chdir("/");
      }
      expect(readFileSync(join(s.parent, "trace.md"), "utf8")).toBe("FOREIGN\n");
      expect(idOf(join(s.parent, "trace.md")).ino).toBe(s.foreignId.ino);
    } finally {
      s.cleanup();
    }
  }, 20_000);

  it("rollback restore never overwrites a target that appears after the check and preserves the backup", () => {
    const s = setup();
    try {
      writeFileSync(join(s.parent, ".bak.aabb.trace.md"), "OLD\n", { mode: 0o644 });
      const bakId = idOf(join(s.parent, ".bak.aabb.trace.md"));
      process.chdir(s.parent);
      try {
        expect(() =>
          dirfdRestoreBackup(s.parentId, ".bak.aabb.trace.md", "trace.md", bakId, {
            swapAt: "before-link",
            swapWith: s.foreign,
          }),
        ).toThrow(/EEXIST|exist|identity|mismatch/i);
      } finally {
        process.chdir("/");
      }
      expect(readFileSync(join(s.parent, "trace.md"), "utf8")).toBe("FOREIGN\n");
      expect(idOf(join(s.parent, "trace.md")).ino).toBe(s.foreignId.ino);
      expect(readFileSync(join(s.parent, ".bak.aabb.trace.md"), "utf8")).toBe("OLD\n");
      expect(idOf(join(s.parent, ".bak.aabb.trace.md")).ino).toBe(bakId.ino);
    } finally {
      s.cleanup();
    }
  }, 20_000);

  it("move-to-backup never clobbers a pre-existing backup and leaves the target untouched", () => {
    const s = setup();
    try {
      writeFileSync(join(s.parent, "trace.jsonl"), "OLD\n", { mode: 0o644 });
      writeFileSync(join(s.parent, ".bak.aabb.trace.jsonl"), "PRECIOUS\n", { mode: 0o644 });
      const oldId = idOf(join(s.parent, "trace.jsonl"));
      process.chdir(s.parent);
      try {
        expect(() =>
          dirfdMoveToBackup(s.parentId, "trace.jsonl", ".bak.aabb.trace.jsonl", oldId),
        ).toThrow(/EEXIST|exist/i);
      } finally {
        process.chdir("/");
      }
      expect(readFileSync(join(s.parent, "trace.jsonl"), "utf8")).toBe("OLD\n");
      expect(readFileSync(join(s.parent, ".bak.aabb.trace.jsonl"), "utf8")).toBe("PRECIOUS\n");
    } finally {
      s.cleanup();
    }
  }, 20_000);
});
